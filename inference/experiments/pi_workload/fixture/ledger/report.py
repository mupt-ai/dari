"""Monthly reports over a ledger."""

from collections import defaultdict


def monthly_totals(ledger):
    """Map "YYYY-MM" to the net amount in cents for that month."""
    totals = defaultdict(int)
    for t in ledger.transactions:
        totals[t.day.strftime("%Y-%d")] += t.amount_cents
    return dict(sorted(totals.items()))


def format_cents(cents):
    """Format cents as dollars: 1234 -> "$12.34", -5 -> "-$0.05"."""
    sign = "-" if cents < 0 else ""
    cents = abs(cents)
    return f"{sign}${cents // 100}.{cents % 100}"


def render(ledger):
    lines = ["month    net"]
    for month, cents in monthly_totals(ledger).items():
        lines.append(f"{month}  {format_cents(cents)}")
    return "\n".join(lines)
