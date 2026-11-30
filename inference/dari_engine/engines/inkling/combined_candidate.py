"""Independent candidate with compact projections and bounded KV growth."""

from . import inkling_model
from .chunk_cache import append
from .direct_routes import Direct
from .projection_storage import compact
from .ragged_dispatch import RaggedMoE
from .shared_decode import decode, decode_rows
from .sparse_prefill import attention


class CandidateExperts(RaggedMoE):
    split = True


class Candidate(inkling_model.Model):
    prefill_attention = staticmethod(attention)
    expert_class = CandidateExperts
    global_prefill_store = staticmethod(append)
    long_decode_attention = staticmethod(decode)
    long_rows_attention = staticmethod(decode_rows)

    def __init__(self, path, **kw):
        super().__init__(path, **kw)
        compact(self)


class DirectModel(Candidate):
    """Use direct routed prefill; other paths are identical."""

    expert_class = Direct
