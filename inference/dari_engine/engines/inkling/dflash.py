"""DFlash 2 draft model for speculative decoding (``incoai/Inkling-2-Mini-DFlash2``).

A five-layer transformer drafts a block in one forward: the next token and
seven mask rows, which attend to each other in both directions and to keys
built from the target's features at the trailing committed positions. Each
sublayer's input and output pass a two-tap convolution along the block whose
coefficients come from the row itself. The target's vocabulary head scores
every row; a selector then walks one path through each row's top candidates,
correcting a candidate's score by the token chosen before it.

Interchangeable with ``draft.Draft``, the head the checkpoint bundles.
"""

import json
from pathlib import Path

import mlx.core as mx

from .draft import SOFTCAP, VOCAB, apply, dense, heads, norm, recent, ring, top

HEADS, KV_HEADS, HEAD_DIM = 32, 8, 128
GROUP = 16  # Channels that share a convolution coefficient.


def rope(x, offset):
    return mx.fast.rope(
        x, HEAD_DIM, traditional=False, base=1e4, scale=1.0, offset=offset
    )


def convolve(x, delta, base):
    """Each row's channels as a mix of its own and the row's before it in the block."""
    groups = x.astype(mx.float32).reshape(1, x.shape[1], -1, GROUP)
    taps = base.reshape(1, 1, 2, -1, GROUP) + delta.astype(mx.float32)[..., None]
    before = mx.concatenate([mx.zeros_like(groups[:, :1]), groups[:, :-1]], axis=1)
    mixed = taps[:, :, 0] * groups + taps[:, :, 1] * before
    return mixed.reshape(x.shape).astype(mx.bfloat16)


class DFlash:
    BLOCK = 8
    # Proposals only steer verification, so the draft reads 8-bit weights and
    # screens the vocabulary with a 4-bit copy of the head before scoring the
    # survivors against the target's own rows.
    BITS, VOCAB_BITS, SCREEN = 8, 4, 32

    def __init__(self, snapshot, target):
        snapshot = Path(snapshot)
        config = json.loads((snapshot / "config.json").read_text())
        flash = config["dflash_config"]
        assert flash["block_size"] == self.BLOCK
        assert flash["target_layer_ids"] == [5, 23, 41, 48]
        assert flash["selector_softcap_mode"] == "after_correction"
        self.target = target
        self.mask = flash["mask_token_id"]
        self.candidates = flash["selector_top_k"]
        # A row reads itself and the window's other positions before it.
        self.context = config["sliding_window"] - 1
        w = mx.load(str(snapshot / "model.safetensors"))

        def scale(name):
            return w[name].astype(mx.float32)

        def stack(*names):
            return dense(mx.concatenate([w[n] for n in names]), self.BITS)

        self.fc = stack("fc.weight")
        self.hidden_norm, self.norm = scale("hidden_norm.weight"), scale("norm.weight")
        self.layers = []
        for i in range(config["num_hidden_layers"]):
            p = f"layers.{i}."
            a = p + "self_attn."
            self.layers.append(
                {
                    "input": scale(p + "input_layernorm.weight"),
                    "post": scale(p + "post_attention_layernorm.weight"),
                    "q_norm": scale(a + "q_norm.weight"),
                    "k_norm": scale(a + "k_norm.weight"),
                    "qkv": stack(*(a + n + "_proj.weight" for n in "qkv")),
                    "kv": stack(a + "k_proj.weight", a + "v_proj.weight"),
                    "o": stack(a + "o_proj.weight"),
                    "gate_up": stack(
                        p + "mlp.gate_proj.weight", p + "mlp.up_proj.weight"
                    ),
                    "down": stack(p + "mlp.down_proj.weight"),
                    # Per sublayer: the fixed taps of its input and output
                    # convolutions, and the projection that adjusts them.
                    "attention_taps": scale(p + "attention_conv.base_kernel"),
                    "attention_kernel": stack(
                        p + "attention_conv.kernel_projection.weight"
                    ),
                    "mlp_taps": scale(p + "mlp_conv.base_kernel"),
                    "mlp_kernel": stack(p + "mlp_conv.kernel_projection.weight"),
                }
            )
        s = "candidate_selector."
        self.state = w[s + "hidden_projection.weight"].T
        self.predecessor = w[s + "predecessor_codebook"]
        self.successor = w[s + "successor_codebook"]
        self.head = target.w["lm_head.weight"]
        assert "lm_head.scales" not in target.w, "DFlash scores BF16 head rows"
        self.screen = dense(self.head[:VOCAB], self.VOCAB_BITS)
        mx.eval(self.__dict__)

    def extend(self, state, features, keep=None):
        """Append context keys and values for the next committed positions:
        one per row of *features*, or only the first *keep* of them, a count
        that may still be on the GPU.

        Only the trailing window is ever read, so only its rows are projected.
        Each layer keeps them in a ring a block longer than the window: rows
        past the committed count are never read and are written over by the
        next positions.
        """
        n = features.shape[1]
        start = state.get("offset", 0)
        features = features[:, -self.context :]
        first = start + n - features.shape[1]
        c = norm(apply(features, self.fc), self.hidden_norm)
        kv = state["kv"] = list(state.get("kv") or [None] * len(self.layers))
        for i, layer in enumerate(self.layers):
            k, v = mx.split(apply(c, layer["kv"]), 2, axis=-1)
            k, v = rope(heads(k, KV_HEADS, layer["k_norm"]), first), heads(v, KV_HEADS)
            kv[i] = tuple(
                ring(old, new, first, self.context + self.BLOCK)
                for old, new in zip(kv[i] or (None, None), (k, v))
            )
        state["offset"] = start + (n if keep is None else keep)

    def rows(self, state, token):
        """The block's final hidden rows: the anchor's, then one per drafted position."""
        position = state["offset"]
        masks = mx.full((self.BLOCK - 1,), self.mask, mx.int32)
        x = self.target.embed(mx.concatenate([token, masks])[None])
        slots = self.context + self.BLOCK
        mask = mx.concatenate(
            [recent(position, self.context, slots), mx.zeros(self.BLOCK)]
        ).astype(mx.bfloat16)
        stream = 0
        for layer, (ck, cv) in zip(self.layers, state["kv"]):
            stream = stream + x.astype(mx.float32)
            h = norm(stream, layer["input"])
            kernel = apply(h, layer["attention_kernel"]).reshape(
                1, self.BLOCK, 2, 2, -1
            )
            h = convolve(h, kernel[:, :, 0], layer["attention_taps"][0])
            q, k, v = mx.split(
                apply(h, layer["qkv"]), [HEADS * HEAD_DIM, 5120], axis=-1
            )
            q = rope(heads(q, HEADS, layer["q_norm"]), position)
            k = rope(heads(k, KV_HEADS, layer["k_norm"]), position)
            k = mx.concatenate([ck, k], axis=2)
            v = mx.concatenate([cv, heads(v, KV_HEADS)], axis=2)
            # Four query heads read each key head: lay them out as its rows.
            a = mx.fast.scaled_dot_product_attention(
                q.reshape(1, KV_HEADS, -1, HEAD_DIM),
                k,
                v,
                scale=HEAD_DIM**-0.5,
                mask=mask,
            )
            a = a.reshape(1, HEADS, self.BLOCK, HEAD_DIM).transpose(0, 2, 1, 3)
            a = apply(a.reshape(1, self.BLOCK, -1), layer["o"])
            a = convolve(a, kernel[:, :, 1], layer["attention_taps"][1])
            stream = stream + a.astype(mx.float32)
            h = norm(stream, layer["post"])
            kernel = apply(h, layer["mlp_kernel"]).reshape(1, self.BLOCK, 2, 2, -1)
            h = convolve(h, kernel[:, :, 0], layer["mlp_taps"][0])
            g, u = mx.split(apply(h, layer["gate_up"]), 2, axis=-1)
            x = apply(g * mx.sigmoid(g) * u, layer["down"])
            x = convolve(x, kernel[:, :, 1], layer["mlp_taps"][1])
        return norm(stream + x.astype(mx.float32), self.norm)[0]

    def propose(self, state, token, depth, temperature=0.0):
        """Draft *depth* tokens after *token*, the not-yet-consumed next token.

        Returns the drafted ids and the probability of each; when sampling,
        also each row's candidates and their distribution.
        """
        token = mx.array(token).reshape(1).astype(mx.int32)
        rows = self.rows(state, token)[1 : depth + 1]
        ids = top(apply(rows[None], self.screen)[0], self.SCREEN)
        exact = self.head[ids].astype(mx.float32) @ rows.astype(mx.float32)[..., None]
        pick = mx.argpartition(-exact[..., 0], self.candidates - 1, axis=-1)
        pick = pick[:, : self.candidates]
        ids = mx.take_along_axis(ids, pick, axis=-1)
        unary = mx.take_along_axis(exact[..., 0], pick, axis=-1)
        # scores[slot, p, c]: candidate c of the slot after candidate p of the
        # slot before it (after the anchor, for the first slot).
        anchor = mx.broadcast_to(token[None], (1, self.candidates))
        before = self.predecessor[mx.concatenate([anchor, ids[:-1]])]
        before = before.astype(mx.float32) * (rows @ self.state)[:, None]
        after = self.successor[ids].astype(mx.float32).swapaxes(-2, -1)
        scores = SOFTCAP * mx.tanh((unary[:, None] + before @ after) / SOFTCAP)
        at, tokens, sure, rows = mx.array(0), [], [], []
        for slot in range(depth):
            row = scores[slot, at]
            if temperature:
                row = row / temperature
                at = mx.random.categorical(row)
                rows.append(mx.softmax(row))
                sure.append(rows[-1][at])
            else:
                at = mx.argmax(row)
                sure.append(mx.softmax(row)[at])
            tokens.append(ids[slot, at].reshape(1))
        if not tokens:
            return mx.array([], mx.int32), None
        if temperature:
            return mx.concatenate(tokens), mx.stack(sure), (ids, mx.stack(rows))
        return mx.concatenate(tokens), mx.stack(sure)
