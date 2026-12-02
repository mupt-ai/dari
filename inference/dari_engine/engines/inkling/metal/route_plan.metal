// Route L tokens in one threadgroup: each simdgroup picks a token's eight experts exactly as
// top8.metal does, then each of the first 128 threads lists one expert's routes in token order,
// and the selected experts are listed first so a grid of S rows reaches all of them. Only the
// first live[0] tokens are routed: a block's rows past them read no expert.

threadgroup uint chosen[L * 8];
threadgroup uint totals[4];
uint lane = thread_index_in_simdgroup, simd = simdgroup_index_in_threadgroup,
     t = thread_position_in_threadgroup.x;
for (uint row = simd; row < L; row += 8) {
    float probability[4], priority[4];
    for (uint j = 0; j < 4; j++) {
        uint expert = j * 32 + lane;
        probability[j] = 1.f / (1.f + exp(-logits[row * 128 + expert]));
        priority[j] = probability[j] + bias[expert];
    }
    float weights[8];
    float total = 0;
    for (uint i = 0; i < 8; i++) {
        uint best_local = 0;
        for (uint j = 1; j < 4; j++)
            if (priority[j] > priority[best_local])
                best_local = j;
        float best_priority = simd_max(priority[best_local]);
        uint winner =
            simd_min(priority[best_local] == best_priority ? 32 * best_local + lane : 128u);
        float unbiased_weight = simd_broadcast(probability[best_local], winner % 32);
        if (lane == winner % 32)
            priority[best_local] = -INFINITY;
        if (lane == 0) {
            chosen[row * 8 + i] = winner;
            weights[i] = unbiased_weight;
            total += unbiased_weight;
        }
    }
    if (lane == 0)
        for (uint i = 0; i < 8; i++)
            coeff[row * 8 + i] = (weights[i] / (total + 1e-20f)) * 8.f;
}
threadgroup_barrier(mem_flags::mem_threadgroup);
uint count = 0;
if (t < 128) {
    for (uint route = 0; route < min(uint(L), live[0]) * 8; route++)
        if (chosen[route] == t)
            slots[t * L + count++] = route;
    counts[t] = count;
}
uint active = t < 128 && count > 0;
uint rank = simd_prefix_exclusive_sum(active);
if (simd < 4 && lane == 31)
    totals[simd] = rank + active;
threadgroup_barrier(mem_flags::mem_threadgroup);
if (t < 128) {
    uint before = 0;
    for (uint s = 0; s < simd; s++)
        before += totals[s];
    uint all = totals[0] + totals[1] + totals[2] + totals[3];
    uint at = active ? before + rank : all + t - before - rank;
    if (at < S)
        experts[at] = t;
}
