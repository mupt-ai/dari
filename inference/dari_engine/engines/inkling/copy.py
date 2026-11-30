"""Propose tokens by copying what followed the latest earlier match of the context's tail.

Coding agents echo their context constantly: rewritten files, quoted code, tool
arguments. When the last several tokens occurred before, the tokens that
followed them are a free proposal the target verifies like any draft.

A tool call's arguments are JSON, so a file echoed there reads differently from
the file in the context: every newline and quote is escaped. From the first
tool call on, the context as it reads inside a JSON string is a second source.
"""


class Copy:
    N = 3  # Tokens indexed per lookup.
    MATCH = 8  # Matched tokens needed before a copy is worth verifying.
    LONG = 16  # Matched tokens of a match that is more than fresh.
    REACH = 32  # Tokens compared to rank two sources.

    def __init__(self, marker=None, escape=None):
        # How far back the last proposal's match agreed: 0 for a fresh match,
        # 1 from LONG tokens, 2 for the whole compared tail. A copy under way
        # agrees all the way back and mostly continues; a shorter match is as
        # often a similar line that goes on differently.
        self.grade = 0
        self.follower = {}  # n-gram -> index of the token that followed it
        self.indexed = self.N
        # *marker* opens a tool call's JSON; *escape* maps tokens to the tokens
        # of the same text inside a JSON string.
        self.marker, self.escape = marker, escape
        self.escaped = None  # That second source and its n-gram index.
        self.watched = None  # Committed tokens already checked for *marker*.

    def propose(self, tokens, token, depth):
        """Up to *depth* tokens to follow the committed *tokens* and pending *token*."""
        # Index every n-gram whose follower is committed. The context's own
        # tail is never indexed yet, so a lookup finds an earlier occurrence.
        follower = self.follower
        for end in range(self.indexed, len(tokens)):
            follower[tuple(tokens[end - self.N : end])] = end
        # A tool call opened in this response, not one the prompt shows.
        new = tokens[len(tokens) if self.watched is None else self.watched :]
        self.watched = len(tokens)
        opened = token == self.marker or self.marker in new
        if self.escape and self.escaped is None and opened:
            source = self.escape(tokens)
            index = {
                tuple(source[end - self.N : end]): end
                for end in range(self.N, len(source))
            }
            self.escaped = source, index
        self.indexed = max(self.indexed, len(tokens))
        if len(tokens) < self.MATCH:
            return []
        # The source whose text before the match agrees with the tail further
        # back; inside a tool call that tells a file from its JSON form.
        tail = (*tokens[-self.REACH :], token)
        best, proposal = self.MATCH - 1, []
        for source, index in (self.escaped or ((), {})), (tokens, follower):
            at = index.get(tail[-self.N :])
            if at is None:
                continue
            n = 0
            while n < min(at, len(tail)) and source[at - 1 - n] == tail[-1 - n]:
                n += 1
            # Short matches are mostly coincidences; require a longer one.
            if n > best:
                best, proposal = n, source[at : at + depth]
        self.grade = (best >= self.LONG) + (best == len(tail))
        return proposal
