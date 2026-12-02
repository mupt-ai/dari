// Each selected expert's weight rows are read once however many of the (at most L) tokens chose
// it; past eight routes, later batches of routes reread the rows from cache. Each lane group
// reduces RPL output channels. A block's tokens share most of their experts, so the list of S
// selected ones is mostly empty at its end: a grid row walks every ROWS-th entry from its own
// and stops at the first without routes, and few threadgroups start with nothing to do.

uint lane = thread_index_in_simdgroup, q = lane % LANES;
uint row =
    ((threadgroup_position_in_grid.x * SIMDGROUPS + simdgroup_index_in_threadgroup) * (32 / LANES) +
     lane / LANES) *
    RPL;
#define ROUTES(R)                                                                                  \
    case R:                                                                                        \
        if constexpr (R <= L)                                                                      \
            lane_rows<R, LANES, RPL, K, N, ACT, FP8>(a, weights, group, routed + first, row, q,    \
                                                     global, out);                                 \
        break;
for (uint listed = threadgroup_position_in_grid.y; listed < S; listed += ROWS) {
    uint expert = experts[listed], routes = counts[expert];
    if (routes == 0)
        return;
    const device uchar *weights = (const device uchar *)w + (expert * N + row) * (FP8 ? K : K / 2);
    const device uchar *group = sc + (expert * N + row) * (K / (FP8 ? 32 : 16));
    const device uint *routed = slots + expert * L;
    float global = FP8 ? 1.f : gs[expert] / 2688.f;
    for (uint first = 0; first < routes; first += 8)
        switch (min(routes - first, 8u)) {
            ROUTES(1)
            ROUTES(2)
            ROUTES(3)
            ROUTES(4)
            ROUTES(5)
            ROUTES(6)
            ROUTES(7)
            ROUTES(8)
        }
}
