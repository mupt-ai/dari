// A verification block's rows times BF16 weights, as MLX's wide matrix-vector product computes
// them (mlx/backend/metal/kernels/gemv.h, GemvWide: the same lanes, the same order of sums, so
// the same bits), except that rows past live[0] are not computed: they leave as zeros. The
// block's rows go in chunks of VECS; a chunk none of whose rows is live reads no weights, which
// is a pass over the matrix saved on every round that verifies few rows.

constexpr int unroll = 8;
constexpr int rows_per_simdgroup = 32 / LANES, rows_per_tg = rows_per_simdgroup * (LANES / 8);
const uint3 tid = threadgroup_position_in_grid, tgpg = threadgroups_per_grid;
const short k_lane = thread_index_in_simdgroup % LANES, sg_row = thread_index_in_simdgroup / LANES;
const int out_row =
    tid.y * rows_per_tg + rows_per_simdgroup * simdgroup_index_in_threadgroup + sg_row;
// Clamped tail rows read valid memory; the guarded writes below never store them.
const int row = min(out_row, N - 1);
const device bfloat4 *w4 = (const device bfloat4 *)(w + int64_t(row) * K);
const device bfloat4 *x4 = (const device bfloat4 *)x;
const int n_v4 = K / 4, n_main = n_v4 - n_v4 % (LANES * unroll), n_chunks = (M + VECS - 1) / VECS;
// Chunks beyond the grid's columns round-robin onto the same threadgroups.
for (int chunk = tid.x; chunk < n_chunks; chunk += tgpg.x) {
    const int vec0 = chunk * VECS;
    float result[VECS] = {0};
    if (uint(vec0) < live[0]) {
        int x_off4[VECS];
        for (int v = 0; v < VECS; v++)
            x_off4[v] = min(vec0 + v, M - 1) * n_v4;
        for (int base = 0; base < n_main; base += LANES * unroll) {
            float4 wf[unroll];
            MLX_MTL_PRAGMA_UNROLL
            for (int i = 0; i < unroll; i++)
                wf[i] = float4(w4[base + i * LANES + k_lane]);
            MLX_MTL_PRAGMA_UNROLL
            for (int v = 0; v < VECS; v++) {
                float acc = 0;
                MLX_MTL_PRAGMA_UNROLL
                for (int i = 0; i < unroll; i++)
                    acc += dot(wf[i], float4(x4[x_off4[v] + base + i * LANES + k_lane]));
                result[v] += acc;
            }
        }
        for (int idx = n_main + k_lane; idx < n_v4; idx += LANES) {
            const float4 wf = float4(w4[idx]);
            MLX_MTL_PRAGMA_UNROLL
            for (int v = 0; v < VECS; v++)
                result[v] += dot(wf, float4(x4[x_off4[v] + idx]));
        }
        // The halving shuffles reduce each row's lanes while rows sharing the simdgroup stay
        // apart.
        MLX_MTL_PRAGMA_UNROLL
        for (int v = 0; v < VECS; v++) {
            MLX_MTL_PRAGMA_UNROLL
            for (ushort off = LANES / 2; off >= 1; off >>= 1)
                result[v] += simd_shuffle_down(result[v], off);
        }
    }
    if (k_lane == 0 && out_row < N)
        for (int v = 0; v < VECS; v++)
            if (vec0 + v < M)
                out[int64_t(vec0 + v) * N + out_row] = bfloat(result[v]);
}
