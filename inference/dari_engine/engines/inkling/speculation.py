"""Choose each round's draft depth from round costs and running acceptance.

A round verifies its drafts in one target forward and yields the accepted ones
plus the target's own next token. Deeper rounds accept more but verify more
rows, each routing to its own experts, so pick the depth with the most expected
tokens per millisecond. Costs are timed once at startup.

Two estimates of acceptance: ``Depth`` keeps a running average at each
position, tries a deeper depth now and then so an easy stretch of text can earn
it, and says whether to draft or copy at all. ``Sure`` reads the draft head's
own probabilities for the block just drafted, and says how much of that block
to verify.
"""

from math import log10

PRIOR = 0.6  # Acceptance assumed at a position before any evidence.
RATE = 0.15  # Weight of the latest round in each position's acceptance.
PROBE_EVERY = 8


class Depth:
    def __init__(self, costs, prior=PRIOR):
        self.costs = costs  # costs[d]: ms for a round drafting d tokens.
        self.limit = len(costs) - 1
        self.rate = [prior] * (self.limit + 1)  # P(position i accepted | i - 1 was)
        self.seen = [0] * (self.limit + 1)
        self.rounds = 0

    def at(self, i):
        """Acceptance at position *i*; an untried one behaves like the deepest tried one."""
        while i > 1 and not self.seen[i]:
            i -= 1
        return self.rate[i]

    def tokens(self, depth):
        total = chance = 1.0
        for i in range(1, depth + 1):
            chance *= self.at(i)
            total += chance
        return total

    def rate_of(self, depth):
        """Expected tokens per millisecond of a round drafting *depth* tokens."""
        return self.tokens(depth) / self.costs[depth]

    def next(self):
        self.rounds += 1
        # rate_of for every depth in one pass (this runs while the GPU waits).
        best, top, total, chance, rate = 0, 1 / self.costs[0], 1.0, 1.0, self.rate[1]
        for d in range(1, self.limit + 1):
            if self.seen[d] or d == 1:
                rate = self.rate[d]
            chance *= rate
            total += chance
            if total / self.costs[d] > top:
                best, top = d, total / self.costs[d]
        if self.rounds % PROBE_EVERY == 0:
            return min(best + 1, self.limit)
        return best

    def observe(self, depth, accepted):
        for i in range(1, min(accepted + 1, depth) + 1):
            hit = float(i <= accepted)
            if not self.seen[i]:
                self.rate[i] = self.at(i)
            self.rate[i] += RATE * (hit - self.rate[i])
            self.seen[i] += 1


class Sure:
    """How often a draft holds, by the probability the draft head gave it.

    The head knows more about one block than a running average does: its
    blocks mostly hold entirely or fail early, and its probabilities tell
    which. Drafts are binned by -log10(1 - probability), where the confident
    ones spread out; a bin starts from the probability itself and forgets old
    drafts, so a change of content recalibrates within a few rounds.
    """

    BINS = 12
    PRIOR = 3  # Drafts the head's own probability counts for.
    KEEP = 0.97  # Share of its history a bin keeps per draft.
    TIE = 0.02  # A rate this close to the best loses to a cheaper round.

    def __init__(self):
        self.held = [0.0] * self.BINS
        self.seen = [0.0] * self.BINS

    def bin(self, p):
        return min(self.BINS - 1, int(-4 * log10(max(1 - p, 1e-3))))

    def chance(self, p):
        b = self.bin(p)
        return (self.held[b] + self.PRIOR * p) / (self.seen[b] + self.PRIOR)

    def observe(self, sure, accepted):
        """*sure* of a round's verified drafts, the first *accepted* of which held."""
        for i, p in enumerate(sure[: accepted + 1]):
            b = self.bin(p)
            self.held[b] = self.KEEP * self.held[b] + (i < accepted)
            self.seen[b] = self.KEEP * self.seen[b] + 1

    def depth(self, sure, costs):
        """How many of a block's drafts to verify: the most expected tokens per
        millisecond, costs[d] being a round that verifies d of them."""
        tokens, alive, rates = 1.0, 1.0, [1 / costs[0]]
        for p, cost in zip(sure, costs[1:]):
            alive *= self.chance(p)
            tokens += alive
            rates.append(tokens / cost)
        best = max(rates)
        return next(d for d, rate in enumerate(rates) if rate >= best * (1 - self.TIE))
