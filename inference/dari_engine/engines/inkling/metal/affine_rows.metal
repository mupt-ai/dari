// Up to eight input rows times affine-quantized weights (MLX's layout: groups of 64 values with a
// scale and a bias each, low bits first), reading each weight once. A simdgroup computes eight
// output channels for all rows as 8x8 matrix tiles: out^T = W x^T.
//
// Each lane loads 16 contiguous weight bytes (P values) of one channel per block of 4P inputs
// and supplies them to P/2 tiles, two values per tile: from the first and second half of its
// bytes. The dot product does not depend on the order of inputs, so tile t's input index j
// stands for input (j / 2) * P + (j % 2) * P / 2 + t of the block, in the weights and in x alike.
// Simdgroups of a threadgroup split the blocks and add their tiles at the end.

constexpr uint P = 128 / BITS, BLOCK = 4 * P, BYTES = K * BITS / 8;
static_assert(K % BLOCK == 0, "inputs must fill whole blocks");
uint lane = thread_index_in_simdgroup, simd = simdgroup_index_in_threadgroup;
uint qid = lane / 4, fm = (qid & 4) + (lane / 2) % 4, fn = (qid & 2) * 2 + (lane % 2) * 2;
uint n0 = threadgroup_position_in_grid.x * 8, channel = min(n0 + fm, uint(N - 1));
const device uchar *weights = (const device uchar *)w + channel * BYTES + (fn / 2) * 16;
const device bfloat *xs[2] = {a + min(fn, uint(M - 1)) * K, a + min(fn + 1, uint(M - 1)) * K};
float live[2] = {float(fn < M), float(fn + 1 < M)};
simdgroup_float8x8 acc = make_filled_simdgroup_matrix<float, 8, 8>(0.f);
for (uint kb = simd * BLOCK; kb < K; kb += SPLIT * BLOCK) {
    uint4 packed = *(const device uint4 *)(weights + kb * BITS / 8);
    uint g = (channel * K + kb + (fn / 2) * P) / 64;
    float scale = float(scales[g]), bias = float(biases[g]);
    uint xk = kb + (fm / 2) * P + (fm % 2) * (P / 2);
    float x[2][P / 2];
#pragma unroll
    for (uint r = 0; r < 2; r++)
#pragma unroll
        for (uint i = 0; i < P / 2; i += 4) {
            float4 v = float4(*(const device bfloat4 *)(xs[r] + xk + i)) * live[r];
            for (uint c = 0; c < 4; c++)
                x[r][i + c] = v[c];
        }
#pragma unroll
    for (uint t = 0; t < P / 2; t++) {
        // Values t of the first and second eight bytes.
        uint lo, hi;
        if (BITS == 8) {
            lo = (packed[t / 4] >> (8 * (t % 4))) & 0xff;
            hi = (packed[2 + t / 4] >> (8 * (t % 4))) & 0xff;
        } else {
            lo = (packed[t / 8] >> (4 * (t % 8))) & 0xf;
            hi = (packed[2 + t / 8] >> (4 * (t % 8))) & 0xf;
        }
        simdgroup_float8x8 A, B;
        A.thread_elements()[0] = fma(scale, float(lo), bias);
        A.thread_elements()[1] = fma(scale, float(hi), bias);
        B.thread_elements()[0] = x[0][t];
        B.thread_elements()[1] = x[1][t];
        simdgroup_multiply_accumulate(acc, A, B, acc);
    }
}
float2 c = float2(acc.thread_elements()[0], acc.thread_elements()[1]);
if (SPLIT > 1) {
    threadgroup float2 parts[SPLIT][32];
    parts[simd][lane] = c;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (simd != 0)
        return;
    for (uint s = 1; s < SPLIT; s++)
        c += parts[s][lane];
}
if (n0 + fm < N) {
    if (fn < M)
        out[fn * N + n0 + fm] = bfloat(c.x);
    if (fn + 1 < M)
        out[(fn + 1) * N + n0 + fm] = bfloat(c.y);
}
