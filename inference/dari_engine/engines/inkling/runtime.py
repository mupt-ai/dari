"""Single-request Inkling runtime with prefix reuse across requests."""

import json
import time
from itertools import pairwise

import mlx.core as mx
from mlx_lm.utils import load_tokenizer

from .chat_protocol import assistant_events
from .copy import Copy
from .decode_message_gate import GatedModel
from .draft import Draft
from .inkling_model import rewind
from .prefix_cache import Cursor, PrefixCache
from .speculation import Depth, Sure


class Runtime:
    CHUNK = 2048  # Prompt tokens per prefill forward.
    BLOCK = 1024  # Most prompt tokens after the last prefix checkpoint.
    COPY = 31  # Most copied tokens verified in one round.
    PREAMBLE = 256  # Fewest shared prompt tokens worth their own checkpoint.
    DRAFTS = Draft.BLOCK - 1  # Most tokens the draft head proposes.
    COPIES = (0.6, 0.6, 0.9)  # Acceptance first assumed of a copy, by its grade.

    def __init__(self, snapshot, context_window, weights="official"):
        self.cache = PrefixCache()
        config = json.loads((snapshot / "config.json").read_text())
        maximum = config["text_config"]["model_max_length"]
        if not 1 <= context_window <= maximum:
            raise SystemExit(
                f"--context-window must be between 1 and {maximum:,} tokens"
            )
        self.model_max_length = maximum
        self.context_window = context_window
        self.softcap = config["text_config"]["final_logit_softcapping"]
        self.tokenizer = load_tokenizer(
            snapshot, eos_token_ids=[config["eos_token_id"]]
        )
        marker = self.tokenizer.convert_tokens_to_ids
        self.user = marker("<|message_user|>")
        self.invoke = marker("<|content_invoke_tool_json|>")
        self.end = marker("<|end_message|>")
        self.thinking = marker("<|content_thinking|>")
        self.answer = {marker("<|content_text|>"), self.invoke}
        self.previous = []  # The last prompt.
        self.model = GatedModel(snapshot, quantize=weights == "4bit")
        self.draft = Draft(snapshot, self.model)
        self.depth = None  # Fixed draft depth without copying, or None to adapt.
        self.warm()

    def warm(self):
        """Pick this GPU's expert tile, compile every block shape, then time
        each round depth once warm.

        First-use compiles never reach a client, and the timings price depths.
        """
        self.model.experts[0].calibrate()
        cursor = Cursor([], [{} for _ in range(48)])
        _, features = self.model(
            mx.array([list(range(1000, 1016))]), cursor.layers, taps=True
        )
        self.draft.extend(cursor.draft, features)

        def ms(rows, draft):
            state = cursor.checkpoint()
            mx.eval(
                [
                    z
                    for layer in state.layers
                    for z in layer.values()
                    if isinstance(z, mx.array)
                ]
            )
            start = time.perf_counter()
            ids = mx.array([list(range(2000, 2000 + rows))])
            if rows > 1:
                out = self.model.verify(ids, state.layers)[:2]
            else:
                out = self.model(ids, state.layers, taps=True)
            if draft:
                out = out, self.draft.propose(cursor.draft, 2000, rows - 1)[0]
            mx.eval(out)
            return 1000 * (time.perf_counter() - start)

        def costs(rows, draft):
            return [min(ms(n, draft and n > 1) for _ in range(3)) for n in rows]

        self.depths = Depth(costs(range(1, Draft.BLOCK + 1), True))
        self.copy_costs = costs(range(1, self.COPY + 2), False)
        self.graded()
        self.drafted = self.accepted = 0
        # How the head's probabilities have held up, those of the last draft,
        # and the depths the last drafts were verified to.
        self.sure, self.unsure, self.likely = Sure(), [], [self.DRAFTS, 3]

    def graded(self):
        """Start afresh how far copies hold, by the grade of their match."""
        self.copies = [Depth(self.copy_costs, prior) for prior in self.COPIES]
        self.copied = self.copies[0]  # The record of the last copied round.

    def prompt(self, messages, tools):
        ids = self.tokenizer.apply_chat_template(
            messages,
            tools=tools or None,
            return_dict=False,
            tokenize=True,
            add_generation_prompt=False,
            reasoning_effort="low" if tools else "none",
        )
        # With tools, let the model select text or a named invocation.
        return ids + self.tokenizer.encode(
            "<|message_model|>" + ("" if tools else "<|content_text|>"),
            add_special_tokens=False,
        )

    def escaped(self, tokens):
        """The tokens of the same text as it reads inside a JSON string."""
        text = json.dumps(self.tokenizer.decode(tokens), ensure_ascii=False)
        return self.tokenizer.encode(text[1:-1], add_special_tokens=False)

    def sample(self, logits, temperature):
        """Sample each row of *logits*; also return their distributions."""
        if not temperature:
            return mx.argmax(logits, axis=-1), None
        scores = mx.tanh(logits.astype(mx.float32) / self.softcap) * (
            self.softcap / temperature
        )
        return mx.random.categorical(scores), mx.softmax(scores, axis=-1)

    def generate(self, ids, limit, temperature):
        cursor = self.cache.resume(ids)
        self.cached_tokens = len(cursor.tokens)
        # Where the next new conversation will likely diverge: at its first user
        # message, or earlier where this one left a long shared prefix with the
        # last (another working directory, say).
        first = ids.index(self.user) if self.user in ids else 0
        left = (i for i, (a, b) in enumerate(zip(ids, self.previous)) if a != b)
        opening = next(left, first)
        if not self.PREAMBLE <= opening < first:
            opening = first
        self.previous = ids
        # Large chunks prefill faster, but the last one stays within a block so
        # an edit near the end of the prompt can resume from the checkpoint.
        bounds = []
        if self.cached_tokens < len(ids):
            tail = len(ids) - (len(ids) - self.cached_tokens - 1) % self.BLOCK - 1
            bounds = [*range(self.cached_tokens, tail, self.CHUNK), tail, len(ids)]
            if self.PREAMBLE <= opening and self.cached_tokens < opening < len(ids):
                bounds = sorted({*bounds, opening})
        for offset, end in pairwise(bounds):
            if offset >= end:
                continue
            chunk = ids[offset:end]
            # The draft head sees the whole prompt: what it copies from is
            # often far back, and the taps cost almost nothing.
            cursor.logits, features = self.model(
                mx.array([chunk]), cursor.layers, taps=True
            )
            self.draft.extend(cursor.draft, features)
            mx.eval(cursor.logits, cursor.draft["kv"], cursor.draft["feature"])
            cursor.tokens.extend(chunk)
            if 0 < len(ids) - len(cursor.tokens) <= self.BLOCK:
                self.cache.block = cursor.checkpoint()
            if len(cursor.tokens) == opening >= self.PREAMBLE:
                self.cache.preamble = cursor.checkpoint()
        self.cache.prompt = cursor.checkpoint()
        token = self.sample(cursor.logits[0, -1], temperature)[0].item()
        produced, rounds, proposal = 0, [], None
        copy = Copy(self.invoke, self.escaped)
        while produced < limit:
            # Only publish evaluated state. The yielded token itself is not
            # cached until generation resumes and the model consumes it.
            self.cache.tip = cursor
            yield token
            self.cache.tip = None
            produced += 1
            if produced == limit:
                self.cache.tip = cursor
                return
            depth, drafted, q, ready = proposal or self.plan(
                cursor, token, limit - produced, temperature, rounds, copy
            )
            proposal = None
            if not depth:
                logits, features = self.model(
                    mx.array([[token]]), cursor.layers, taps=True
                )
                self.draft.extend(cursor.draft, features)
                cursor.tokens.append(token)
                cursor.logits = logits
                token = self.sample(logits[0, -1], temperature)[0].item()
                continue
            # Verify the drafted block in one forward, then keep the agreed
            # prefix and the target's next token.
            block = mx.concatenate([mx.array([token]), drafted])
            logits, features, commit = ready or self.model.verify(
                block[None], cursor.layers
            )
            journal = commit()
            accepted, token = self.verify(logits[0], drafted, q, temperature)
            block = block.tolist()
            self.drafted += depth
            self.accepted += accepted
            rounds[-1][1] = accepted
            # Settle and start drafting the next round before handing out this
            # round's tokens, so the GPU works while the client consumes them.
            undo = dict(cursor.draft), len(cursor.tokens)
            self.settle(cursor, journal, block, logits, features, accepted + 1)
            if produced + accepted + 1 < limit:
                proposal = self.plan(
                    cursor,
                    token,
                    limit - produced - accepted - 1,
                    temperature,
                    rounds,
                    copy,
                )
            for i in range(1, accepted + 1):
                try:
                    yield block[i]
                except GeneratorExit:
                    # Keep only what precedes the token the client stopped at.
                    cursor.draft.clear()
                    cursor.draft.update(undo[0])
                    del cursor.tokens[undo[1] :]
                    self.settle(cursor, journal, block, logits, features, i)
                    self.cache.tip = cursor
                    raise
                produced += 1
        self.cache.tip = cursor

    def plan(self, cursor, token, budget, temperature, rounds, copy):
        """Choose this round's proposal and start drafting it on the GPU.

        Copying from the context wins when its tail occurred before and copies
        have paid off; otherwise the draft head proposes, and a copy may extend
        its block. *rounds* holds [depth, accepted, copied] per round of this
        request. Returns the proposal's depth and tokens, the draft's
        distributions when sampling, and the verification if already built.
        """
        if rounds:
            depth, accepted, copied = rounds[-1]
            (self.copied if copied else self.depths).observe(depth, accepted)
            if not copied:
                self.sure.observe(self.unsure[:depth], accepted)
        self.unsure = []
        if token == self.end and self.closing(cursor.tokens):
            # Only the end of the turn follows an answer's or a call's end: a
            # block drafted past it would be verified for nothing.
            rounds.append([0, 0, False])
            return 0, None, None, None
        depth = self.depths.next() if self.depth is None else self.depth
        depth = min(depth, budget)
        # Copy when the context's tail occurred before and copies of matches
        # this good have been paying off at least as well as the draft head.
        most = min(self.COPY, budget)
        found = copy.propose(cursor.tokens, token, most) if self.depth is None else []
        holding = self.copies[copy.grade]
        copied = found[: holding.next()] if found else []
        if copied and holding.rate_of(len(copied)) >= self.depths.rate_of(depth):
            self.copied = holding
            rounds.append([len(copied), 0, True])
            return len(copied), mx.array(copied), None, None
        if not depth:
            rounds.append([0, 0, False])
            return 0, None, None, None
        ready = None
        if self.depth is None and not temperature:
            depth, drafted, ready = self.gauge(cursor, token, min(self.DRAFTS, budget))
            if not depth:
                rounds.append([0, 0, False])
                return 0, None, None, None
            q = None
        else:
            drafted, q = self.draft.propose(cursor.draft, token, depth, temperature)
            mx.async_eval(drafted)
            q = q if temperature else None
        # A copy the draft head agrees with usually holds for another block.
        # Taking it also shows how copies fare when the head is hard to beat.
        copied = found[: 2 * Draft.BLOCK]
        if (
            len(copied) > depth >= Draft.BLOCK // 2
            and not temperature
            and copied[:depth] == drafted.tolist()
        ):
            self.copied = holding
            rounds.append([len(copied), 0, True])
            return len(copied), mx.array(copied), None, None
        rounds.append([depth, 0, False])
        return depth, drafted, q, ready

    def closing(self, tokens):
        """Whether the message being written is an answer or a call, not thinking."""
        for token in reversed(tokens):
            if token == self.thinking or token in self.answer:
                return token != self.thinking
        return False

    def gauge(self, cursor, token, depth):
        """Draft a whole block and verify as much as the head is sure of.

        The head's blocks mostly hold entirely or fail early, and its own
        probabilities tell which far better than a running average. Returns
        how many drafts to verify, those drafts, and their verification when
        one of the forwards built while the draft ran has that width.
        """
        drafted, sure = self.draft.propose(cursor.draft, token, depth)
        mx.async_eval(drafted, sure)
        block = mx.concatenate([mx.array([token]), drafted])[None]
        ready = {
            d: self.model.verify(block[:, : d + 1], cursor.layers)
            for d in self.likely
            if d <= depth
        }
        self.unsure = sure.tolist()
        # Verifying none still paid for the draft.
        costs = [self.depths.costs[0] + self.depths.costs[1] - self.copy_costs[1]]
        depth = self.sure.depth(self.unsure, costs + self.depths.costs[1:])
        self.likely = [depth, *(d for d in self.likely if d != depth)][:2]
        return depth, drafted[:depth], ready.get(depth)

    def settle(self, cursor, journal, block, logits, features, keep):
        """Consume the first *keep* rows of a verified block."""
        rewind(cursor.layers, journal, keep)
        self.draft.extend(cursor.draft, features[:, :keep])
        cursor.tokens.extend(block[:keep])
        cursor.logits = logits[:, keep - 1 : keep]

    def verify(self, logits, drafted, q, temperature):
        """Count the accepted drafts and choose the token after them.

        Greedy decoding accepts a draft equal to the target's argmax. Sampling
        accepts with probability min(1, p/q) and corrects a rejection from the
        normalized excess max(0, p - q), which keeps the target distribution.
        A copied token is certain (q is one there), so it is accepted with p.
        """
        depth = drafted.shape[0]
        choice, p = self.sample(logits, temperature)
        if not temperature:
            choice = choice.tolist()
            drafted = drafted.tolist()
            accepted = 0
            while accepted < depth and choice[accepted] == drafted[accepted]:
                accepted += 1
            return accepted, choice[accepted]
        rows = mx.arange(depth)
        ratio = p[rows, drafted] if q is None else p[rows, drafted] / q[rows, drafted]
        keep = (mx.random.uniform(shape=(depth,)) < ratio).tolist()
        accepted = keep.index(False) if False in keep else depth
        if accepted == depth:
            return accepted, choice[depth].item()
        if q is None:
            excess = p[accepted].at[drafted[accepted]].multiply(0)
        else:
            excess = mx.maximum(p[accepted] - q[accepted], 0)
        return accepted, mx.random.categorical(mx.log(excess)).item()

    def events(self, ids, limit, temperature, tool_names):
        return assistant_events(
            self.tokenizer, self.generate(ids, limit, temperature), tool_names, limit
        )

    def encode_raw(self, prompt):
        return self.tokenizer.encode(prompt, add_special_tokens=False)
