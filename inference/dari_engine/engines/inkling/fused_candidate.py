"""Independent prefill fusion candidate. Decode uses the direct-route engine."""

from . import prefill_mix
from .combined_candidate import DirectModel
from .direct_routes import Direct
from .implicit_messages import ImplicitMessageBank
from .local_head_fir import filtered


class HoistedExperts(Direct):
    hoist_addresses = True


class FusedModel(DirectModel):
    prefill_mix = prefill_mix
    local_prefill_heads = staticmethod(filtered)
    compact_message_bank = True
    message_bank_type = ImplicitMessageBank
    expert_class = HoistedExperts

    @staticmethod
    def prefill_attention(q, k, v, rel, sinks, local):
        from .matrix_device import matrix_accelerator

        # From 512 rows the accelerator's attention beats the strips on an
        # M5 Pro (700 new rows after 5,800: 548 -> 490 ms to the first
        # token). It rounds differently, by about as much as two chunkings of
        # one prompt differ. Below 512 it changed the logits more than that.
        if matrix_accelerator() and q.shape[1] >= 512:
            from .nax_attention import attention

            return attention(q, k, v, rel, sinks, local)
        from .sparse_prefill import attention

        return attention(q, k, v, rel, sinks, local, 32, 64, whole=True)

    def __init__(self, path, **kw):
        from .packed_message_gate import pack

        super().__init__(path, **kw)
        for w in self.layers:
            for name in ("q", "k", "v", "mlp"):
                p = name + "_message_gate."
                if p + "forget_gate_proj.weight" in w:
                    w[p + "packed_pair"] = pack(
                        w[p + "forget_gate_proj.weight"],
                        w[p + "message_gate_proj.weight"],
                    )
