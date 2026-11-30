"""Paged append for chronological global KV."""

import mlx.core as mx


def capacity(cap, end):
    """Positions a cache of *cap* holds once it must reach *end*."""
    # Never double a big global cache: after 4k the spare capacity per visit is
    # bounded by 4095 tokens, irrespective of total request length.
    page = min(4096, max(256, cap))
    return ((end + page - 1) // page) * page if end > cap else cap


def reserve(previous, end, dtype):
    """The cache's key and value buffers, grown to hold *end* positions."""
    if previous is None:
        return tuple(mx.zeros((1, 8, capacity(0, end), 128), dtype) for _ in range(2))
    cap = previous[0].shape[2]
    grow = capacity(cap, end) - cap
    if not grow:
        return previous
    return tuple(mx.pad(z, [(0, 0), (0, 0), (0, grow), (0, 0)]) for z in previous)


def append(previous, k, v, offset):
    end = offset + k.shape[2]
    cap = 0 if previous is None else previous[0].shape[2]
    new_cap = capacity(cap, end)

    def put(old, new):
        if old is None:
            # Keep the cache head-major even if the projections are token-major.
            return (
                mx.contiguous(new)
                if new_cap == end
                else mx.pad(new, [(0, 0), (0, 0), (0, new_cap - end), (0, 0)])
            )
        if cap < new_cap:
            old = mx.pad(old, [(0, 0), (0, 0), (0, new_cap - cap), (0, 0)])
        old[:, :, offset:end] = new
        return old

    buf = tuple(
        put(old, new) for old, new in zip(previous or (None, None), (k, v), strict=True)
    )
    return buf[0][:, :, :end], buf[1][:, :, :end], buf
