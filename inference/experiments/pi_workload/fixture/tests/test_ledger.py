import unittest
from datetime import date

from ledger.model import Ledger, Transaction
from ledger.parse import parse_amount, parse_rows
from ledger.report import format_cents, monthly_totals


def sample():
    ledger = Ledger()
    for row in parse_rows(
        [
            "2026-01-03,coffee,-4.50,checking,food",
            "2026-01-15,salary,2000,checking,income",
            "2026-02-01,rent,-1200,checking,home",
            "2026-02-14,flowers,-35.05,card,gift;home",
        ]
    ):
        ledger.add(row)
    return ledger


class LedgerTest(unittest.TestCase):
    def test_parse_amount(self):
        self.assertEqual(parse_amount("12.34"), 1234)
        self.assertEqual(parse_amount("-0.5"), -50)
        self.assertEqual(parse_amount("7"), 700)

    def test_balance(self):
        self.assertEqual(sample().balance("checking"), 79550)

    def test_between_is_inclusive(self):
        got = sample().between(date(2026, 1, 3), date(2026, 2, 1))
        self.assertEqual([t.description for t in got], ["coffee", "salary", "rent"])

    def test_monthly_totals(self):
        self.assertEqual(monthly_totals(sample()), {"2026-01": 199550, "2026-02": -123505})

    def test_format_cents(self):
        self.assertEqual(format_cents(1234), "$12.34")
        self.assertEqual(format_cents(-5), "-$0.05")
        self.assertEqual(format_cents(100), "$1.00")

    def test_by_tag(self):
        self.assertEqual([t.description for t in sample().by_tag("home")], ["rent", "flowers"])

    def test_empty_description(self):
        with self.assertRaises(ValueError):
            Ledger().add(Transaction(date(2026, 1, 1), "  ", 1, "checking"))


if __name__ == "__main__":
    unittest.main()
