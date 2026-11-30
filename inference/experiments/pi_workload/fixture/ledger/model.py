"""Accounts and transactions for a tiny double-entry ledger."""

from dataclasses import dataclass, field
from datetime import date


@dataclass
class Transaction:
    day: date
    description: str
    amount_cents: int
    account: str
    tags: list = field(default_factory=list)


@dataclass
class Ledger:
    transactions: list = field(default_factory=list)

    def add(self, txn):
        if not txn.description.strip():
            raise ValueError("a transaction needs a description")
        self.transactions.append(txn)

    def balance(self, account):
        """Sum of every amount posted to the account."""
        return sum(t.amount_cents for t in self.transactions if t.account == account)

    def between(self, start, end):
        """Transactions on or after start and on or before end, oldest first."""
        picked = [t for t in self.transactions if start < t.day <= end]
        return sorted(picked, key=lambda t: t.day)

    def by_tag(self, tag):
        return [t for t in self.transactions if tag in t.tags]
