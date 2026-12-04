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

import mlx.core as mx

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

    def observe(self, sure, accepted):
        """*sure* of a round's verified drafts, the first *accepted* of which held."""
        for i, p in enumerate(sure[: accepted + 1]):
            b = self.bin(p)
            self.held[b] = self.KEEP * self.held[b] + (i < accepted)
            self.seen[b] = self.KEEP * self.seen[b] + 1

    def live(self, sure, costs, sampled=False):
        """How many of a block's rows to verify, its first (the token the
        drafts follow) included: the drafts that make the most expected
        tokens per millisecond, costs[d] being a round that verifies d of
        them.

        *sure* is the head's confidence in each draft, which may still be on
        its way from the GPU; the count is computed there too, as a
        one-element array, so a round need not wait for either.

        Whether a *sampled* draft is tested must not depend on the draft
        itself, or the tested drafts stop following the head's distribution
        and acceptance no longer keeps the target's. Its confidence is the
        head's before drawing it (``Draft.draws``), and the later drafts,
        which follow from it, count only as an average one: a sampled block
        goes on to a draft while some depth past it pays more than stopping
        before it, by what the drafts so far tell.
        """
        bins = (-4 * mx.log10(mx.maximum(1 - sure, 1e-3))).astype(mx.int32)
        bins = mx.minimum(bins, self.BINS - 1)
        held, seen = mx.array(self.held)[bins], mx.array(self.seen)[bins]
        holds = (held + self.PRIOR * sure) / (seen + self.PRIOR)
        costs = mx.array(costs[: sure.shape[0] + 1])
        if not sampled:
            # A draft counts only if every draft before it held.
            alive = mx.cumprod(holds)
            tokens = mx.concatenate([mx.array([1.0]), 1 + mx.cumsum(alive)])
            rates = tokens / costs
            depth = mx.argmax(rates >= rates.max() * (1 - self.TIE))
            return depth.astype(mx.uint32).reshape(1) + 1
        n = sure.shape[0]
        average = (sum(self.held) + PRIOR * self.PRIOR) / (sum(self.seen) + self.PRIOR)
        # Row k - 1: the rates of every depth knowing the first k drafts.
        known = mx.arange(n)[None] < mx.arange(1, n + 1)[:, None]
        alive = mx.cumprod(mx.where(known, holds[None], average), axis=1)
        tokens = mx.concatenate([mx.ones((n, 1)), 1 + mx.cumsum(alive, axis=1)], 1)
        rates = tokens / costs
        later = mx.arange(n + 1)[None] >= mx.arange(1, n + 1)[:, None]
        best = mx.where(later, rates, 0).max(axis=1)
        stop = mx.take_along_axis(rates, mx.arange(n)[:, None], axis=1)[:, 0]
        depth = mx.cumprod((best > stop).astype(mx.int32)).sum()
        return depth.astype(mx.uint32).reshape(1) + 1
