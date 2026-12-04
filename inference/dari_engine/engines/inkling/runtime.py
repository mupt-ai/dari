"""Single-request Inkling runtime with prefix reuse across requests."""

import hashlib
import json
import time
from itertools import groupby, pairwise, takewhile

import mlx.core as mx
from jinja2.exceptions import TemplateError
from mlx_lm.utils import load_tokenizer

from dari_engine.protocol import image

from .chat_protocol import assistant_events
from .copy import Copy
from .decode_message_gate import GatedModel
from .dflash import DFlash
from .draft import Draft
from .inkling_model import rewind
from .prefix_cache import Cursor, PrefixCache
from .speculation import PROBE_EVERY, Depth, Sure
from .vision import Vision, decode

# A prompt stands for an image's cells with ids no token has: IMAGE + key *
# CELLS + cell, the key a digest of the image. Different images then never
# share a cached prefix, and the same image resumes from one.
IMAGE = 1 << 32
CELLS = 1 << 14  # More cells than a 4096px image has (103 x 103).

TOUCHED = 24  # Buffers one dispatch of ``touch`` reads; a kernel binds 31.
# Reads the first element of each of its inputs, wherever they lie in their
# buffers: enough for Metal to count the buffers as used.
touch = mx.fast.metal_kernel(
    name="inkling_touch",
    input_names=[f"a{i}" for i in range(TOUCHED)],
    output_names=["out"],
    ensure_row_contiguous=False,
    source="out[0] = " + " + ".join(f"float(a{i}[0])" for i in range(TOUCHED)) + ";",
)


def arrays(holder):
    """Every array *holder* reaches through the engine's objects, lists,
    tuples and dicts."""
    found, seen, pending = [], set(), [holder]
    while pending:
        item = pending.pop()
        if id(item) in seen:
            continue
        seen.add(id(item))
        if isinstance(item, mx.array):
            if item.size:
                found.append(item)
        elif isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list | tuple):
            pending.extend(item)
        elif type(item).__module__.startswith("dari_engine"):
            pending.extend(vars(item).values())
    return found


class Runtime:
    CHUNK = 2048  # Most prompt tokens a prefill forward takes.
    COPY = 31  # Most copied tokens verified in one round.
    PREAMBLE = 256  # Fewest shared prompt tokens worth their own checkpoint.
    DRAFTS = Draft.BLOCK - 1  # Most tokens the draft head proposes.
    START = 5  # The visit a verification is started up to before it is submitted whole.
    COPIES = (0.6, 0.6, 0.9)  # Acceptance first assumed of a copy, by its grade.
    AWAKE = 600  # Seconds after a request that its memory is kept resident.
    PRICE = 0.1  # Weight of the latest round in the round costs.

    def __init__(self, snapshot, context_window, weights="official", draft=None):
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
        # A request without a temperature samples as the publisher does.
        # Greedy decoding falls into repeating itself on long agent turns.
        generation = json.loads((snapshot / "generation_config.json").read_text())
        self.temperature = generation["temperature"] if generation["do_sample"] else 0
        self.tokenizer = load_tokenizer(
            snapshot, eos_token_ids=[config["eos_token_id"]]
        )
        marker = self.tokenizer.convert_tokens_to_ids
        self.user = marker("<|message_user|>")
        self.invoke = marker("<|content_invoke_tool_json|>")
        self.end = marker("<|end_message|>")
        self.thinking = marker("<|content_thinking|>")
        self.answer = {marker("<|content_text|>"), self.invoke}
        self.placeholder = marker("<|unused_200054|>")  # An image cell.
        self.previous = []  # The last prompt.
        self.pictures = {}  # The last prompt's images' pixels, by key.
        self.model = GatedModel(snapshot, quantize=weights == "4bit")
        self.vision = Vision(snapshot)
        # The checkpoint's own draft head, or a DFlash 2 draft model's snapshot.
        self.draft = DFlash(draft, self.model) if draft else Draft(snapshot, self.model)
        self.depth = None  # Fixed draft depth without copying, or None to adapt.
        self.warm()
        self.weights = arrays([self.model, self.draft, self.vision])
        self.served = time.monotonic()

    def warm(self):
        """Pick this GPU's expert tile, compile every block shape, then time
        each round depth once warm.

        First-use compiles never reach a client, and the timings price depths.
        They are taken after a prompt chunk: a round's rows read the context,
        so each further row costs more there than after a few tokens.
        """
        self.model.experts[0].calibrate()
        cursor = Cursor([], [{} for _ in range(48)])
        _, features = self.model(
            mx.array([list(range(1000, 1000 + self.CHUNK))]), cursor.layers, taps=True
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
            # A drafted round verifies a whole block, *rows* of it for real,
            # and so does a round of one token.
            width = Draft.BLOCK if draft or rows == 1 else rows
            ids = mx.array([list(range(2000, 2000 + width))])
            logits, features, _ = self.model.verify(ids, state.layers, mx.array([rows]))
            # What a greedy round evaluates: the picks, not the logits.
            picked = self.choose(logits, features, 0)
            out = [z for z in picked if z is not None], features
            if draft:
                out = out, self.draft.propose(cursor.draft, 2000, rows - 1)[0]
            mx.eval(out)
            return 1000 * (time.perf_counter() - start)

        def costs(rows, draft):
            return [min(ms(n, draft and n > 1) for _ in range(3)) for n in rows]

        self.depths = Depth(costs(range(1, Draft.BLOCK + 1), True))
        self.copy_costs = costs(range(1, self.COPY + 2), False)
        # What drafting a block adds to a round, measured once.
        self.drafting = self.depths.costs[1] - self.copy_costs[1]
        self.graded()
        self.drafted = self.accepted = 0
        # How the head's probabilities have held up, and those of the last draft.
        self.sure, self.unsure, self.probed = Sure(), [], False
        # Sampled drafts hold less often, and sampled rounds cost more: they
        # keep records of their own.
        self.sampled = Depth(list(self.depths.costs)), Sure()

    def policy(self, temperature):
        """The depth and confidence records of greedy or of sampled rounds."""
        return self.sampled if temperature else (self.depths, self.sure)

    def graded(self):
        """Start afresh how far copies hold, by the grade of their match."""
        self.copies = [Depth(self.copy_costs, prior) for prior in self.COPIES]
        self.copied = self.copies[0]  # The record of the last copied round.

    def prompt(self, messages, tools, effort=None):
        """The prompt's ids, one per image cell for each image part. The
        images' pixels stay in ``pictures`` for the generation that follows;
        an image the last prompt had is not decoded again. *effort* is the
        request's thinking effort; without one a turn with tools thinks a
        little and a plain chat does not."""
        urls = [
            url
            for message in messages
            if isinstance(message.get("content"), list)
            for part in message["content"]
            if (url := image(part)) is not None
        ]
        last, self.pictures, keys = self.pictures, {}, []
        for url in urls:
            key = int.from_bytes(hashlib.blake2b(url.encode(), digest_size=8).digest())
            if key not in self.pictures:
                self.pictures[key] = (
                    last[key] if key in last else decode(url, self.context_window // 4)
                )
            keys.append(key)
        ids = []
        for token in self.template(messages, tools, effort):
            if token != self.placeholder:
                ids.append(token)
                continue
            key = keys.pop(0)
            rows, columns = Vision.grid(self.pictures[key])
            ids.extend(IMAGE + key * CELLS + cell for cell in range(rows * columns))
        return ids

    def template(self, messages, tools, effort=None):
        if effort is None:
            effort = "low" if tools else "none"
        try:
            ids = self.tokenizer.apply_chat_template(
                messages,
                tools=tools or None,
                return_dict=False,
                tokenize=True,
                add_generation_prompt=False,
                reasoning_effort=effort,
            )
        except TemplateError as error:  # The template rejects an unknown effort.
            raise ValueError(str(error)) from error
        # With tools, let the model select text or a named invocation.
        return ids + self.tokenizer.encode(
            "<|message_model|>" + ("" if tools else "<|content_text|>"),
            add_special_tokens=False,
        )

    def escaped(self, tokens):
        """The tokens of the same text as it reads inside a JSON string."""
        text = [token for token in tokens if token < IMAGE]
        text = json.dumps(self.tokenizer.decode(text), ensure_ascii=False)
        return self.tokenizer.encode(text[1:-1], add_special_tokens=False)

    def choose(self, logits, features, temperature):
        """A block's sampled token for every row, the rows' distributions when
        sampling, and when greedy whether each pick is proven: the model then
        finds the largest logit without reading the whole head (``Model.pick``)
        and *logits* stay uncomputed; ``settled`` decides the rows left unproven.
        """
        picked = None if temperature else self.model.pick(features[0, :, -2304:])
        if picked is None:
            return *self.sample(logits[0], temperature), None
        return picked[0], None, picked[1]

    def settled(self, choice, proven, features, live):
        """*choice* with every live row the screen left unproven decided from
        the whole head; *choice* itself when there was none."""
        if proven is None or all(proven.tolist()[:live]):
            return choice
        picks = choice.tolist()
        for row, sure in enumerate(proven.tolist()[:live]):
            if not sure:
                picks[row] = self.model.largest(features[0, row, -2304:])
        return mx.array(picks)

    def sample(self, logits, temperature):
        """Sample each row of *logits*; also return their distributions."""
        if not temperature:
            return mx.argmax(logits, axis=-1), None
        scores = mx.tanh(logits.astype(mx.float32) / self.softcap) * (
            self.softcap / temperature
        )
        return mx.random.categorical(scores), mx.softmax(scores, axis=-1)

    def rest(self):
        """Keep what the next request reads resident; call it every half
        second between requests.

        Metal lets go of buffers no command used for a second or two, and the
        first forward after that waits for them: 50 ms on an M4 Pro and 90 on
        an M5 Pro for a new prompt, and twice the whole wait for a turn that
        resumes a cached conversation. Reading one element of each buffer
        counts as using it. After AWAKE seconds without a request the memory
        is the system's to reclaim again.
        """
        if time.monotonic() - self.served < self.AWAKE:
            held = self.weights + arrays(self.cache)
            held += held[: -len(held) % TOUCHED]
            mx.async_eval(
                [
                    touch(
                        inputs=held[at : at + TOUCHED],
                        grid=(1, 1, 1),
                        threadgroup=(1, 1, 1),
                        output_shapes=[(1,)],
                        output_dtypes=[mx.float32],
                    )[0]
                    for at in range(0, len(held), TOUCHED)
                ]
            )

    def forwards(self, cached, end, opening):
        """Where a prompt's tokens past the *cached* ones split into forwards.

        A forward reads every weight once however few its rows, a tenth of a
        second on an M5 Pro, so a prompt takes as few forwards as CHUNK rows
        each allow, of even length: a short one costs nearly what a long one
        does. The checkpoint at *opening* is taken inside whichever forward
        passes it; only within three rows of a forward's start, where the
        filters' histories reach back before it, does a forward end there.
        """
        if end == cached:
            return []
        count = -(-(end - cached) // self.CHUNK)
        bounds = [cached + (end - cached) * i // count for i in range(count + 1)]
        if any(start < opening < start + 3 for start in bounds[:-1]):
            bounds = sorted({*bounds, opening})
        return bounds

    def inputs(self, chunk, encoded):
        """A prompt chunk's token ids for the model, and the rows and
        embeddings of its image cells. Each image is encoded once per
        prompt, into *encoded*, and only when a forward reads its cells."""
        tokens = [self.placeholder if token >= IMAGE else token for token in chunk]
        tokens = mx.array([tokens])
        rows = [row for row, token in enumerate(chunk) if token >= IMAGE]
        if not rows:
            return tokens, None
        cells = []

        def occurrence(row):
            # An image's key, and where its first cell's row would be: the
            # same image sent twice is two runs.
            key, cell = divmod(chunk[row] - IMAGE, CELLS)
            return key, row - cell

        for (key, _), run in groupby(rows, occurrence):
            run = list(run)
            if key not in encoded:
                encoded[key] = self.vision(self.pictures[key])
            first = (chunk[run[0]] - IMAGE) % CELLS
            cells.append(encoded[key][first : first + len(run)])
        return tokens, (mx.array(rows), mx.concatenate(cells))

    def generate(self, ids, limit, temperature):
        self.served = time.monotonic()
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
        encoded = {}
        for offset, end in pairwise(
            self.forwards(len(cursor.tokens), len(ids), opening)
        ):
            chunk = ids[offset:end]
            tokens, pictures = self.inputs(chunk, encoded)
            # Where the next conversation will resume, when this forward
            # passes it: the forward hands back the state it had there.
            mark = None
            if self.PREAMBLE <= opening and offset < opening < end:
                mark = {"rows": opening - offset}
            # The draft head sees the whole prompt: what it copies from is
            # often far back, and the taps cost almost nothing.
            cursor.logits, features = self.model(
                tokens, cursor.layers, taps=True, mark=mark, pictures=pictures
            )
            preamble = None
            if mark:
                context = dict(cursor.draft)
                self.draft.extend(context, features[:, : mark["rows"]])
                preamble = Cursor(
                    ids[:opening], mark["layers"], mark["logits"], context
                ).checkpoint()
            self.draft.extend(cursor.draft, features)
            # Nothing waits for a chunk here: the next one is built while
            # the GPU works on this one, and the first token waits for all.
            mx.async_eval(
                cursor.logits,
                cursor.draft,
                arrays([preamble.layers, preamble.draft]) if preamble else [],
            )
            if preamble:
                self.cache.preamble = preamble
            self.cache.dropped = None
            cursor.tokens.extend(chunk)
            if len(cursor.tokens) < len(ids):
                # Where an edit further on in this prompt resumes.
                self.cache.block = cursor.checkpoint()
            if len(cursor.tokens) == opening >= self.PREAMBLE:
                self.cache.preamble = cursor.checkpoint()
        self.cache.dropped = None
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
            if proposal is None:
                began = time.perf_counter()
                proposal = self.plan(
                    cursor, token, limit - produced, temperature, rounds, copy
                )
                planning = time.perf_counter() - began
            (depth, drafted, q, ready, gate), proposal = proposal, None
            ahead = None
            if not depth:
                # One token, through the forward that verifies blocks with
                # only its first row live: a token is computed the same way
                # whether or not a round drafted beside it.
                block = [token] + [0] * self.DRAFTS
                logits, features, commit = self.model.verify(
                    mx.array([block]), cursor.layers, mx.array([1])
                )
                self.settle(cursor, commit(), block, logits, features, 1)
                choice, _, proven = self.choose(logits, features, temperature)
                token = self.settled(choice, proven, features, 1)[0].item()
                continue
            # Verify the drafted block in one forward, then keep the agreed
            # prefix and the target's next token.
            began = time.perf_counter()
            logits, features, commit = ready or self.model.verify(
                mx.concatenate([mx.array([token]), drafted])[None], cursor.layers
            )
            journal = commit()
            if temperature:
                # How many drafts hold and the token after them, decided on
                # the GPU like the greedy picks.
                held, following = self.accept(
                    logits, drafted, q, temperature, gate[0] if gate else None
                )
            else:
                choice, _, proven = self.choose(logits, features, 0)
            if gate:
                # The draft, the count of rows worth verifying and the
                # verification itself are all still on the GPU: start the
                # verification, which the GPU is about to need. So is what
                # follows from it: how many drafts hold, the token after
                # them, and the next round's draft, which the GPU then starts
                # without waiting to be told this round's outcome. That
                # draft is a second evaluation: one finishes as a whole, and
                # the outcome must not wait for it.
                # MLX walks a whole evaluation before the GPU sees any of
                # it, and this one is thousands of operations. Its first
                # visits take no time to walk: with them started, the GPU
                # has work while the host walks the rest.
                mx.async_eval(cursor.layers[self.START]["post_mlp_convolution"])
                live, sure = gate
                if temperature:
                    mx.async_eval(held, following, features)
                else:
                    mx.async_eval(choice, features, [] if proven is None else proven)
                    agreed = choice[:-1] == drafted
                    agreed &= mx.arange(self.DRAFTS) < live - 1
                    held = mx.cumprod(agreed.astype(mx.int32)).sum()
                    following = choice[held]
                ahead = dict(cursor.draft)
                self.draft.extend(ahead, features, held + 1)
                ahead = (
                    ahead,
                    *self.draft.propose(ahead, following, self.DRAFTS, temperature),
                )
                mx.async_eval(*ahead[1:])
                # Read back how much of the block this round verified. The
                # GPU is on to the next draft by then: anything new asked of
                # it, were it a slice, would wait for that draft.
                depth = live.item() - 1
                self.unsure = sure.tolist()[:depth]
                rounds[-1][0], drafted = depth, mx.array(drafted.tolist()[:depth])
            block = [token, *drafted.tolist()]
            if temperature:
                accepted, token = held.item(), following.item()
            else:
                settled = self.settled(choice, proven, features, depth + 1)
                if settled is not choice:
                    # A draft started from a pick that was not proven goes too.
                    choice, ahead = settled, None
                accepted, token = self.verify(choice, drafted)
            seconds = planning + time.perf_counter() - began
            self.price(rounds[-1][2], depth, seconds, temperature)
            self.drafted += depth
            self.accepted += accepted
            rounds[-1][1] = accepted
            # Settle and start drafting the next round before handing out this
            # round's tokens, so the GPU works while the client consumes them.
            undo = dict(cursor.draft), len(cursor.tokens)
            self.settle(cursor, journal, block, logits, features, accepted + 1, ahead)
            if produced + accepted + 1 < limit:
                began = time.perf_counter()
                proposal = self.plan(
                    cursor,
                    token,
                    limit - produced - accepted - 1,
                    temperature,
                    rounds,
                    copy,
                    ahead,
                )
                planning = time.perf_counter() - began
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

    def price(self, copied, depth, seconds, temperature):
        """Move the round costs toward what a round just took.

        A round deep in a long context costs more than the ones timed at
        start, by about as much at every depth, so the whole table shifts.
        """
        costs = self.copy_costs if copied else self.policy(temperature)[0].costs
        step = self.PRICE * (1000 * seconds - costs[depth])
        for i in range(len(costs)):
            costs[i] += step

    def plan(self, cursor, token, budget, temperature, rounds, copy, ahead=None):
        """Choose this round's proposal and start drafting it on the GPU,
        unless the round before already did (*ahead*).

        Copying from the context wins when its tail occurred before and copies
        have paid off; otherwise the draft head proposes, and a copy may extend
        its block. *rounds* holds [depth, accepted, copied] per round of this
        request. Returns the proposal's depth and tokens, the draft's
        distributions when sampling, and the verification if already built.
        """
        depths, sure = self.policy(temperature)
        if rounds:
            depth, accepted, copied = rounds[-1]
            if copied:
                self.copied.observe(depth, accepted)
            else:
                # A probe tests drafts the head was unsure of: they say how
                # its confidence holds, not how drafts usually do.
                if not self.probed:
                    depths.observe(depth, accepted)
                sure.observe(self.unsure[:depth], accepted)
        self.unsure, self.probed = [], False
        if token == self.end and self.closing(cursor.tokens):
            # Only the end of the turn follows an answer's or a call's end: a
            # block drafted past it would be verified for nothing.
            rounds.append([0, 0, False])
            return 0, None, None, None, None
        depth = depths.next() if self.depth is None else self.depth
        depth = min(depth, budget)
        # Copy when the context's tail occurred before and copies of matches
        # this good have been paying off at least as well as the draft head.
        most = min(self.COPY, budget)
        found = copy.propose(cursor.tokens, token, most) if self.depth is None else []
        # Image cells are prompt rows, not tokens the model could write.
        found = list(takewhile(lambda proposed: proposed < IMAGE, found))
        holding = self.copies[copy.grade]
        copied = found[: holding.next()] if found else []
        if copied and holding.rate_of(len(copied)) >= depths.rate_of(depth):
            self.copied = holding
            rounds.append([len(copied), 0, True])
            return len(copied), mx.array(copied), None, None, None
        if not depth:
            rounds.append([0, 0, False])
            return 0, None, None, None, None
        ready = gate = q = None
        if self.depth is None:
            depth = self.DRAFTS
            drafted, q, ready, gate = self.gauge(
                cursor, token, budget, temperature, ahead
            )
        else:
            drafted, *q = self.draft.propose(cursor.draft, token, depth, temperature)
            mx.async_eval(drafted)
            q = q if temperature else None
        # A copy the draft head agrees with usually holds for another block.
        # Taking it also shows how copies fare when the head is hard to beat.
        copied = found[: 2 * Draft.BLOCK]
        if copied and not temperature:
            sure = gate[0].item() - 1 if gate else depth
            if len(copied) > sure >= Draft.BLOCK // 2 and (
                copied[:sure] == drafted.tolist()[:sure]
            ):
                self.copied = holding
                rounds.append([len(copied), 0, True])
                return len(copied), mx.array(copied), None, None, None
        rounds.append([depth, 0, False])
        return depth, drafted, q, ready, gate

    def closing(self, tokens):
        """Whether the message being written is an answer or a call, not thinking."""
        for token in reversed(tokens):
            if token == self.thinking or token in self.answer:
                return token != self.thinking
        return False

    def gauge(self, cursor, token, budget, temperature, ahead):
        """Draft a whole block, unless *ahead* holds it, and build its
        verification, as much of it as the head is sure of and at most
        *budget* drafts.

        The head's blocks mostly hold entirely or fail early, and its own
        probabilities tell which far better than a running average. Nothing
        waits for them here: the draft, the count of rows they make worth
        verifying and the verification of the whole block go to the GPU
        together, and the block's rows past that count read no expert and
        attend to nothing. The block is always whole, so a row is computed
        the same way however many of its rows a round verifies. Returns the
        drafts, their distributions when sampling, the verification, and what
        the round reads back: that count and the head's confidences.
        """
        drafted, *q = (
            ahead[1:]
            if ahead
            else self.draft.propose(cursor.draft, token, self.DRAFTS, temperature)
        )
        sure = q[0]
        if temperature:
            # Each row's confidence before its draw (``Sure.live``).
            sure = q[1][1].max(axis=-1)
        depths, record = self.policy(temperature)
        # Verifying none still paid for the draft.
        costs = [depths.costs[0] + self.drafting, *depths.costs[1:]]
        live = record.live(sure, costs, sampled=temperature > 0)
        # Halfway between the depth record's own probes, which it must see.
        self.probed = temperature and depths.rounds % PROBE_EVERY == PROBE_EVERY // 2
        if self.probed:
            # Drafts never tested never correct an estimate that keeps them
            # untested: now and then test one. The round count, not the
            # drafts, decides, so sampling still keeps the target's law.
            live = mx.maximum(live, 2)
        live = mx.minimum(live, budget + 1)
        mx.async_eval(drafted, sure, live)
        block = mx.concatenate([mx.array([token]), drafted])[None]
        verified = self.model.verify(block, cursor.layers, live)
        return drafted, q if temperature else None, verified, (live, sure)

    def settle(self, cursor, journal, block, logits, features, keep, ahead=None):
        """Consume the first *keep* rows of a verified block. A draft started
        *ahead* already extended the draft's context by them."""
        rewind(cursor.layers, journal, keep)
        cursor.tokens.extend(block[:keep])
        cursor.logits = logits[:, keep - 1 : keep]
        if ahead:
            cursor.draft.update(ahead[0], offset=len(cursor.tokens))
        else:
            self.draft.extend(cursor.draft, features[:, :keep])

    def verify(self, choice, drafted):
        """Count the drafts equal to the target's greedy picks *choice*, and
        return the pick after them."""
        choice, drafted = choice.tolist(), drafted.tolist()
        accepted = 0
        while accepted < len(drafted) and choice[accepted] == drafted[accepted]:
            accepted += 1
        return accepted, choice[accepted]

    def accept(self, logits, drafted, q, temperature, live=None):
        """How many sampled drafts hold and the token after them, both left
        on the GPU: speculative sampling, which keeps the target's
        distribution.

        A draft holds with probability min(1, p/q), its probability under the
        target over its probability under the draft. A rejected one is
        replaced from the normalized excess max(0, p - q); after the last
        draft, or the last of the first *live* rows the round verified, the
        token comes from p itself. *q* holds each draft's probability and
        each row's candidates with their distribution; a copied block has
        none (None), being certain of each token.
        """
        rows = drafted.shape[0]
        scores = logits[0, : rows + 1].astype(mx.float32)
        scores = mx.tanh(scores / self.softcap) * (self.softcap / temperature)
        p = mx.softmax(scores, axis=-1)
        chances = mx.ones(rows) if q is None else q[0]
        ratio = mx.take_along_axis(p[:rows], drafted[:, None], axis=-1)[:, 0] / chances
        last = rows if live is None else live - 1
        tested = mx.random.uniform(shape=(rows,)) < ratio
        tested &= mx.arange(rows) < last
        held = mx.cumprod(tested.astype(mx.int32)).sum()
        at = mx.minimum(held, rows - 1)
        if q is None:
            draft = mx.zeros(p.shape[1]).at[drafted[at]].add(1.0)
        else:
            candidates, distribution = q[1]
            draft = mx.zeros(p.shape[1]).at[candidates[at]].add(distribution[at])
        excess = mx.maximum(p[held] - mx.where(held < last, draft, 0), 0)
        return held, mx.random.categorical(mx.log(excess))

    def events(self, ids, limit, temperature, tool_names):
        return assistant_events(
            self.tokenizer, self.generate(ids, limit, temperature), tool_names, limit
        )

    def encode_raw(self, prompt):
        return self.tokenizer.encode(prompt, add_special_tokens=False)
