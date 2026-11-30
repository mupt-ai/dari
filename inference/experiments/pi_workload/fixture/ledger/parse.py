"""Read transactions from CSV rows: day,description,amount,account,tags."""

import csv
from datetime import date

from .model import Transaction


def parse_amount(text):
    """"12.34" -> 1234 cents, "-0.5" -> -50 cents."""
    text = text.strip()
    negative = text.startswith("-")
    whole, _, frac = text.lstrip("-").partition(".")
    cents = int(whole or 0) * 100 + int((frac + "00")[:2])
    return -cents if negative else cents


def parse_rows(lines):
    for row in csv.reader(lines):
        if not row or row[0].startswith("#"):
            continue
        day, description, amount, account, *rest = row
        tags = [t for t in (rest[0].split(";") if rest else []) if t]
        yield Transaction(date.fromisoformat(day), description, parse_amount(amount), account, tags)
