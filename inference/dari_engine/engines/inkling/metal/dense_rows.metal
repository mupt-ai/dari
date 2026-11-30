// Nine to thirty-two input rows times BF16 weights [N, K], reading each weight once. A simdgroup
// computes eight output channels for all rows as 8x8 matrix tiles, out^T = W x^T, one
// accumulator per eight rows.
//
// Each lane loads eight contiguous weights of one channel per block of 32 inputs and supplies
// them to four tiles, two values per tile: from the first and second half of its eight. The
// dot product does not depend on the order of inputs, so tile t's input index j stands for
// input (j / 2) * 8 + (j % 2) * 4 + t of the block, in the weights and in x alike.
// Simdgroups of a threadgroup split the blocks and add their tiles at the end.

constexpr uint BLOCK = 32, CHUNKS = (M + 7) / 8;
static_assert(K % BLOCK == 0, "inputs must fill whole blocks");
uint lane = thread_index_in_simdgroup, simd = simdgroup_index_in_threadgroup;
uint qid = lane / 4, fm = (qid & 4) + (lane / 2) % 4, fn = (qid & 2) * 2 + (lane % 2) * 2;
uint n0 = threadgroup_position_in_grid.x * 8, channel = min(n0 + fm, uint(N - 1));
const device bfloat4 *weights = (const device bfloat4 *)(w + channel * K + (fn / 2) * 8);
const device bfloat *xs[CHUNKS][2];
float live[CHUNKS][2];
simdgroup_float8x8 acc[CHUNKS];
for (uint c = 0; c < CHUNKS; c++) {
    for (uint r = 0; r < 2; r++) {
        uint row = c * 8 + fn + r;
        xs[c][r] = a + min(row, uint(M - 1)) * K + (fm / 2) * 8 + (fm % 2) * 4;
        live[c][r] = float(row < M);
    }
    acc[c] = make_filled_simdgroup_matrix<float, 8, 8>(0.f);
}
for (uint kb = simd * BLOCK; kb < K; kb += SPLIT * BLOCK) {
    float4 lo = float4(weights[kb / 4]), hi = float4(weights[kb / 4 + 1]);
    float4 x[CHUNKS][2];
#pragma unroll
    for (uint c = 0; c < CHUNKS; c++)
#pragma unroll
        for (uint r = 0; r < 2; r++)
            x[c][r] = float4(*(const device bfloat4 *)(xs[c][r] + kb)) * live[c][r];
#pragma unroll
    for (uint t = 0; t < 4; t++) {
        simdgroup_float8x8 A;
        A.thread_elements()[0] = lo[t];
        A.thread_elements()[1] = hi[t];
#pragma unroll
        for (uint c = 0; c < CHUNKS; c++) {
            simdgroup_float8x8 B;
            B.thread_elements()[0] = x[c][0][t];
            B.thread_elements()[1] = x[c][1][t];
            simdgroup_multiply_accumulate(acc[c], A, B, acc[c]);
        }
    }
}
threadgroup float2 parts[SPLIT][CHUNKS][32];
float2 sum[CHUNKS];
for (uint c = 0; c < CHUNKS; c++) {
    sum[c] = float2(acc[c].thread_elements()[0], acc[c].thread_elements()[1]);
    parts[simd][c][lane] = sum[c];
}
threadgroup_barrier(mem_flags::mem_threadgroup);
if (simd != 0 || n0 + fm >= N)
    return;
for (uint c = 0; c < CHUNKS; c++) {
    for (uint s = 1; s < SPLIT; s++)
        sum[c] += parts[s][c][lane];
    for (uint r = 0; r < 2; r++)
        if (c * 8 + fn + r < M)
            out[(c * 8 + fn + r) * N + n0 + fm] = bfloat(sum[c][r]);
}
