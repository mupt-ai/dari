"""Inkling's official block draft head (``mtp.safetensors``) for speculative decoding.

One forward proposes up to seven tokens. The block is the next token plus seven
learned mask rows, which attend bidirectionally to each other and to context
keys built from the target's features at every committed position. A small
recurrent head then corrects each row's vocabulary scores given the token
chosen before it.
"""

import json

import mlx.core as mx

from .affine_rows import affine_rows, fits
from .chunk_cache import append, reserve
from .shared_decode import decode_rows

WIDTH = 2304
HEADS, KV_HEADS, HEAD_DIM = 24, 8, 128
VOCAB = 200058
SOFTCAP = 30.0
NO_BIAS = mx.zeros((1, HEADS, 1, 1), mx.bfloat16)
NO_SINK = mx.full((1, 8, HEADS), -mx.inf, mx.bfloat16)


def norm(x, weight):
    return mx.fast.rms_norm(x.astype(mx.float32), weight, 1e-6).astype(mx.bfloat16)


def heads(x, n, weight=None):
    x = x.reshape(1, x.shape[1], n, HEAD_DIM)
    if weight is not None:
        x = norm(x, weight)
    return x.transpose(0, 2, 1, 3)


def rope(x, offset):
    return mx.fast.rope(
        x, HEAD_DIM, traditional=False, base=1e6, scale=1.0, offset=offset
    )


def dense(w, bits):
    """A projection from [out, in] weights, affine-quantized when *bits* is set."""
    if not bits:
        return (mx.contiguous(w.T),)
    return (*mx.quantize(w, group_size=64, bits=bits), bits)


def apply(x, p):
    if len(p) == 1:
        return x @ p[0]
    w, scales, biases, bits = p
    if fits(x.size // x.shape[-1], w):
        return affine_rows(x, w, scales, biases, bits)
    return mx.quantized_matmul(
        x, w, scales, biases, transpose=True, group_size=64, bits=bits
    )


def top(scores, n, block=32):
    """Indices of each row's *n* highest scores, in no particular order.

    Partitioning the whole vocabulary sorts it. Instead pick the *n* blocks
    with the highest maxima, then the best *n* of their entries: a block
    holding one of the top *n* has a maximum at least the n-th score, and at
    most *n* blocks do, so the result is exact up to ties.
    """
    rows, size = scores.shape
    pad = -size % block
    blocks = mx.pad(scores, [(0, 0), (0, pad)], constant_values=-mx.inf)
    blocks = blocks.reshape(rows, -1, block)
    best = mx.argpartition(-blocks.max(-1), n - 1, axis=-1)[:, :n]
    ids = (best[..., None] * block + mx.arange(block)).reshape(rows, -1)
    values = mx.take_along_axis(blocks.reshape(rows, -1), ids, axis=-1)
    pick = mx.argpartition(-values, n - 1, axis=-1)[:, :n]
    return mx.take_along_axis(ids, pick, axis=-1)


def ring(previous, rows, start, slots):
    """A layer's context ring of *slots* with *rows* written at the slots of
    their positions, the first being *start*."""
    if previous is None:
        previous = mx.zeros((1, rows.shape[1], slots, HEAD_DIM), rows.dtype)
    at = start % slots
    first = min(rows.shape[2], slots - at)
    previous[:, :, at : at + first] = rows[:, :, :first]
    if first < rows.shape[2]:
        previous[:, :, : rows.shape[2] - first] = rows[:, :, first:]
    return previous


def recent(position, window, slots):
    """The mask a block reads such a ring through: only the slots of the
    *window* positions before *position*, a number or one still on the GPU.

    What a ring holds past them is older rows, or rows written for drafts
    that were then rejected.
    """
    age = (position + (slots - 1) - mx.arange(slots)) % slots
    return mx.where(age < mx.minimum(position, window), 0.0, -mx.inf)


def residual(x, update):
    # The reference rounds the running residual to BF16 before each addition.
    return x.astype(mx.bfloat16).astype(mx.float32) + update.astype(mx.float32)


class Draft:
    BLOCK = 8
    # Proposals only steer verification, which keeps the target's output, so
    # the draft reads narrower weights: 8-bit projections and folded head, and
    # its own 4-bit copy of the vocabulary head. Zero keeps the BF16 weights.
    BITS, VOCAB_BITS = 8, 4
    CANDIDATES = 64

    def __init__(self, snapshot, target):
        config = json.loads((snapshot / "config.json").read_text())["mtp_config"]
        assert config["block_size"] == self.BLOCK
        assert config["target_layer_ids"] == [5, 23, 41, 48]
        self.target = target
        self.local = set(config["local_layer_ids"])
        self.window = config["sliding_window_size"]
        w = mx.load(str(snapshot / "mtp.safetensors"))
        for k in w:
            if "norm" in k:
                w[k] = w[k].astype(mx.float32)

        def stack(*names):
            return dense(mx.concatenate([w[n] for n in names]), self.BITS)

        self.layers = []
        for i in range(config["num_hidden_layers"]):
            p = f"layers.{i}."
            a = p + "self_attn."
            self.layers.append(
                {
                    "input": w[p + "input_layernorm.weight"],
                    "post": w[p + "post_attention_layernorm.weight"],
                    "context": w[p + "dflare_norm.weight"],
                    "q_norm": w[a + "q_norm.weight"],
                    "k_norm": w[a + "k_norm.weight"],
                    "ck_norm": w[a + "k_norm_ctx.weight"],
                    "qkv": stack(*(a + n + "_proj.weight" for n in "qkv")),
                    "ckv": stack(a + "k_proj_ctx.weight", a + "v_proj_ctx.weight"),
                    "o": stack(a + "o_proj.weight"),
                    "gate_up": stack(
                        p + "mlp.gate_proj.weight", p + "mlp.up_proj.weight"
                    ),
                    "down": stack(p + "mlp.down_proj.weight"),
                }
            )
        # Each draft layer, then the proposal head, reads its own softmax
        # mixture of the four target taps.
        fuse = mx.softmax(w["fuse_weight"].astype(mx.float32), axis=-1)
        self.fuse = fuse.astype(mx.bfloat16).astype(mx.float32)
        self.mask = w["mask_embed"]
        self.norm = w["norm.weight"]
        m = "markov_head."
        self.head_norm = w[m + "dflare_norm.weight"]
        self.previous = w[m + "markov_w1.weight"]
        # The recurrent gates read [state, previous token, row, feature]. Only
        # the first two change between steps, so split the projection.
        recurrent = w[m + "rnn_proj.weight"].astype(mx.float32).T
        state = recurrent.shape[1] // 3
        self.step = recurrent[: 2 * state]
        self.static = recurrent[2 * state :], w[m + "rnn_proj.bias"].astype(mx.float32)
        # Fold the latent projection into the shared vocabulary head once:
        # lm_head(h + hidden_out(z)) = lm_head(h) + z @ folded + folded_bias.
        w_head = target.w["lm_head.weight"]
        if "lm_head.scales" in target.w:
            # Share the target's 4-bit head; fold from its dequantized values.
            q = (w_head, target.w["lm_head.scales"], target.w["lm_head.biases"])
            self.vocabulary = (*(z[:VOCAB] for z in q), 4)
            head = mx.dequantize(*self.vocabulary[:3], group_size=64, bits=4)
        else:
            head = w_head[:VOCAB]
            self.vocabulary = dense(head, self.VOCAB_BITS)
        self.folded = head @ w[m + "hidden_out.weight"]
        self.folded_bias = head @ w[m + "hidden_out.bias"]
        mx.eval(self.__dict__)
        # One compiled graph per depth for each kind of sequential proposals.
        self.greedy = mx.compile(self.chain)
        self.sampled = mx.compile(self.draws)

    def recur(self, s, previous, context):
        """Advance the recurrent proposal state past a token (its *previous* row); return its latent."""
        gates = (
            mx.concatenate([s, previous.astype(mx.float32)], axis=-1) @ self.step
            + context
        )
        keep, update, latent = mx.split(gates, 3, axis=-1)
        keep = mx.sigmoid(keep)
        s = keep * s + (1 - keep) * mx.tanh(update)
        return s, mx.tanh(latent).astype(mx.bfloat16)

    def chain(self, token, context, base, candidates):
        """Greedy proposals: each row's best candidate given the previous one,
        and the probability the head gives it among the row's candidates.

        The softcap is monotonic, so greedy selection skips it.
        """
        s = mx.zeros((1, self.step.shape[0] // 2), mx.float32)
        # Read every candidate's rows of the vocabulary-sized tables at once:
        # each read of such a table ends a command buffer, and a proposal of
        # many buffers holds up whoever schedules it.
        folded, following = self.folded[candidates], self.previous[candidates]
        previous, tokens, sure = self.previous[token], [], []
        for i in range(base.shape[0]):
            s, latent = self.recur(s, previous, context[i])
            scores = base[i] + (latent @ folded[i].T)[0]
            best = mx.argmax(scores)
            previous = following[i, best].reshape(1, -1)
            tokens.append(candidates[i, best].reshape(1))
            sure.append(mx.softmax(mx.tanh(scores / SOFTCAP) * SOFTCAP)[best])
        return mx.concatenate(tokens), mx.stack(sure)

    def draws(self, token, context, base, candidates, noise, temperature):
        """Sampled proposals: each row drawn at *temperature* from the head's
        softmax over its candidates given the previous draw, by the
        Gumbel-max trick with *noise* (the graph takes its randomness as an
        input). Returns the draws, each one's probability, and every row's
        distribution over its candidates. A row's largest probability is the
        head's confidence in it before the draw (``Sure.live``)."""
        s = mx.zeros((1, self.step.shape[0] // 2), mx.float32)
        folded, following = self.folded[candidates], self.previous[candidates]
        previous, tokens, chances, rows = self.previous[token], [], [], []
        for i in range(base.shape[0]):
            s, latent = self.recur(s, previous, context[i])
            scores = base[i] + (latent @ folded[i].T)[0]
            scores = mx.tanh(scores / SOFTCAP) * SOFTCAP / temperature
            q = mx.softmax(scores)
            pick = mx.argmax(scores + noise[i])
            previous = following[i, pick].reshape(1, -1)
            tokens.append(candidates[i, pick].reshape(1))
            chances.append(q[pick])
            rows.append(q)
        return mx.concatenate(tokens), mx.stack(chances), mx.stack(rows)

    def extend(self, state, features, keep=None):
        """Append context rows for the next committed positions to *state*:
        one per row of *features*, or only the first *keep* of them, a count
        that may still be on the GPU.

        ``state`` holds the committed position count, each layer's context keys
        (normed and rotated) and values, and the proposal head's latest feature.
        Local layers keep a ring of the trailing window and a block more; the
        global layer pages from ``base``, the first position with context
        rows. Rows past the committed count are never read and are written
        over by the next positions.
        """
        n = features.shape[1]
        start = state.get("offset", 0)
        base = state.setdefault("base", start)
        mixed = self.fuse @ features.reshape(1, n, 4, WIDTH).astype(mx.float32)
        kv = state.get("kv") or [None] * len(self.layers)
        state["kv"] = kv = list(kv)
        for i, layer in enumerate(self.layers):
            c = norm(mixed[:, :, i], layer["context"])
            k, v = mx.split(apply(c, layer["ckv"]), 2, axis=-1)
            k = rope(heads(k, KV_HEADS, layer["ck_norm"]), start)
            v = heads(v, KV_HEADS)
            if i not in self.local:
                # Room for these rows and for the block drafted after them.
                room = reserve(kv[i], start - base + n + self.BLOCK, k.dtype)
                kv[i] = append(room, k, v, start - base)[2]
                continue
            first = start + max(n - self.window, 0)
            kv[i] = tuple(
                ring(old, new[:, :, -self.window :], first, self.window + self.BLOCK)
                for old, new in zip(kv[i] or (None, None), (k, v))
            )
        last = mx.array(n if keep is None else keep).reshape(1) - 1
        state["feature"] = norm(mx.take(mixed[:, :, 3], last, axis=1), self.head_norm)[
            0
        ]
        state["offset"] = start + (n if keep is None else keep)

    def propose(self, state, token, depth, temperature=0.0):
        """Draft *depth* tokens after *token*, the not-yet-consumed next token.

        Returns the drafted ids and the head's probability of each; when
        sampling, also each row's candidates and their distribution.
        """
        position = state["offset"]
        token = mx.array(token).reshape(1).astype(mx.int32)
        x = mx.concatenate(
            [
                self.target.embed(token[None]),
                mx.broadcast_to(self.mask, (1, self.BLOCK - 1, WIDTH)),
            ],
            axis=1,
        )
        slots = self.window + self.BLOCK
        mask = mx.concatenate(
            [recent(position, self.window, slots), mx.zeros(self.BLOCK)]
        ).astype(mx.bfloat16)
        for i, layer in enumerate(self.layers):
            h = norm(x, layer["input"])
            q, k, v = mx.split(
                apply(h, layer["qkv"]), [HEADS * HEAD_DIM, 4096], axis=-1
            )
            q = rope(heads(q, HEADS, layer["q_norm"]), position)
            k = rope(heads(k, KV_HEADS, layer["k_norm"]), position)
            v = heads(v, KV_HEADS)
            if i in self.local:
                ck, cv = state["kv"][i]
                k, v = mx.concatenate([ck, k], axis=2), mx.concatenate([cv, v], axis=2)
                a = mx.fast.scaled_dot_product_attention(
                    q, k, v, scale=HEAD_DIM**-0.5, mask=mask
                )
                a = a.transpose(0, 2, 1, 3).reshape(1, self.BLOCK, HEADS * HEAD_DIM)
            else:
                # Write the block past the committed rows instead of copying the
                # whole context; the next extend overwrites it.
                at = mx.array(position - state["base"]).reshape(1)
                for z, new in zip(state["kv"][i], (k, v)):
                    z[:, :, at + mx.arange(self.BLOCK)] = new
                a = decode_rows(
                    q.transpose(0, 2, 1, 3),
                    *state["kv"][i],
                    NO_BIAS,
                    NO_SINK,
                    length=at + self.BLOCK,
                    full=True,
                )
            x = residual(x, apply(a, layer["o"]))
            g, u = mx.split(apply(norm(x, layer["post"]), layer["gate_up"]), 2, axis=-1)
            x = residual(x, apply(g * mx.sigmoid(g) * u, layer["down"]))
        # Row zero is the anchor; row i predicts the token at its own position.
        rows = norm(x[:, 1 : depth + 1], self.norm)[0]
        base = apply(rows, self.vocabulary) + self.folded_bias
        # The recurrent correction only reorders likely tokens, so score each
        # row's top candidates rather than the whole vocabulary. Verification
        # still decides against the target's full distribution.
        candidates = top(base, self.CANDIDATES)
        base = mx.take_along_axis(base, candidates, axis=-1).astype(mx.float32)
        weight, bias = self.static
        context = mx.concatenate(
            [rows, mx.broadcast_to(state["feature"], rows.shape)], axis=-1
        )
        context = context.astype(mx.float32) @ weight + bias
        if not temperature:
            return self.greedy(token, context, base, candidates)
        noise = mx.random.gumbel(base.shape)
        drawn, chances, q = self.sampled(
            token, context, base, candidates, noise, mx.array(temperature, mx.float32)
        )
        return drawn, chances, (candidates, q)
