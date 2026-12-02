// A few rows' router scores: one SIMD group a row's expert, each lane every 32nd input (every
// 32nd four of them when WIDE, for BF16 rows). MLX's float product takes forty microseconds
// alone for these 128 scores a row, and a visit's experts wait on them: what counts here is how
// few steps a lane takes one after another.

uint lane = thread_index_in_simdgroup, expert = thread_position_in_grid.x / 32,
     row = thread_position_in_grid.y;
const device float *weights = router + expert * 2304;
const device T *input = x + row * 2304;
float score = 0;
if (WIDE) {
    float4 sum = 0;
    for (uint k = lane; k < 576; k += 32)
        sum = fma(float4(((const device bfloat4 *)input)[k]), ((const device float4 *)weights)[k], sum);
    score = (sum.x + sum.y) + (sum.z + sum.w);
} else {
    for (uint k = lane; k < 2304; k += 32)
        score = fma(float(input[k]), weights[k], score);
}
score = simd_sum(score);
if (lane == 0)
    logits[row * 128 + expert] = score;
