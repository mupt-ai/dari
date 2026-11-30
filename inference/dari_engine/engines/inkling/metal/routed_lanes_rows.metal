// Two packed weights to floats through half bit patterns, scaled down by a power of two the
// group scale puts back. NVFP4 nibbles 0 and 4 of a word: 2^-14 of their value. MXFP8 (E4M3)
// bytes 0 and 2: 2^-8 of their value. Subnormals map to subnormals, so no case needs a branch.
METAL_FUNC float2 fp4_pair(uint w) {
    return float2(as_type<half2>(((w & 0x70007u) << 9) | ((w & 0x80008u) << 12)));
}
METAL_FUNC float2 fp8_pair(uint w) {
    return float2(as_type<half2>(((w & 0x7f007fu) << 7) | ((w & 0x800080u) << 8)));
}

// One expert's rows applied to its R routes. Lanes work in groups of LANES on one row's bytes:
// each lane reads 16 contiguous bytes per step (32 NVFP4 or 16 MXFP8 weights), so a group reads
// LANES * 16 bytes of each of its RPL rows per step and no lane idles at the end of a row.
template <uint R, uint LANES, uint RPL, uint K, uint N, bool ACT, bool FP8>
METAL_FUNC void lane_rows(const device bfloat *a, const device uchar *weights,
                          const device uchar *group, const device uint *slots, uint row, uint q,
                          float global, device bfloat *out) {
    constexpr uint BYTES = FP8 ? K : K / 2, STEP = LANES * 16, V = FP8 ? 16 : 32;
    uint source[R];
    for (uint r = 0; r < R; r++)
        source[r] = (ACT ? slots[r] / 8 : slots[r]) * K;
    float total[RPL][R] = {};
    for (uint b = q * 16; b < BYTES; b += STEP) {
        uint4 packed[RPL];
        float scale[RPL][2];
        for (uint j = 0; j < RPL; j++) {
            packed[j] = *(const device uint4 *)(weights + j * BYTES + b);
            if (FP8) {
                scale[j][0] = scale[j][1] =
                    256.f * dequantize_scale<float, 32>(group[j * (K / 32) + b / 32]);
            } else {
                ushort s = *(const device ushort *)(group + j * (K / 16) + b / 8);
                scale[j][0] = 16384.f * dequantize_scale<float, 16>(uchar(s));
                scale[j][1] = 16384.f * dequantize_scale<float, 16>(uchar(s >> 8));
            }
        }
        uint k = FP8 ? b : 2 * b;
        for (uint c = 0; c < V / 8; c++) {
            float4 x[R][2];
            for (uint r = 0; r < R; r++) {
                const device bfloat4 *p = (const device bfloat4 *)(a + source[r] + k + c * 8);
                x[r][0] = float4(p[0]);
                x[r][1] = float4(p[1]);
            }
            for (uint j = 0; j < RPL; j++) {
                float4 v0, v1;
                if (FP8) {
                    float2 p[4];
                    for (uint h = 0; h < 2; h++)
                        for (uint o = 0; o < 2; o++)
                            p[2 * h + o] = fp8_pair(packed[j][c * 2 + h] >> (8 * o));
                    v0 = float4(p[0].x, p[1].x, p[0].y, p[1].y);
                    v1 = float4(p[2].x, p[3].x, p[2].y, p[3].y);
                } else {
                    float2 p[4];
                    for (uint o = 0; o < 4; o++)
                        p[o] = fp4_pair(packed[j][c] >> (4 * o));
                    v0 = float4(p[0].x, p[1].x, p[2].x, p[3].x);
                    v1 = float4(p[0].y, p[1].y, p[2].y, p[3].y);
                }
                float s = scale[j][FP8 ? 0 : c / 2];
                for (uint r = 0; r < R; r++)
                    total[j][r] += s * (dot(x[r][0], v0) + dot(x[r][1], v1));
            }
        }
    }
    for (uint r = 0; r < R; r++) {
        uint dest = slots[r];
        for (uint j = 0; j < RPL; j += 2) {
            float even = total[j][r], odd = total[j + 1][r];
            for (uint o = LANES / 2; o > 0; o /= 2) {
                even += simd_shuffle_xor(even, o);
                odd += simd_shuffle_xor(odd, o);
            }
            even *= global;
            odd *= global;
            if (q != 0)
                continue;
            if (ACT) {
                float g = float(bfloat(even)), u = float(bfloat(odd));
                out[(dest * N + row + j) / 2] =
                    bfloat((4.f * tanh(g * .25f) / (1.f + exp(-g))) * (25.f * tanh(u / 25.f)));
            } else {
                out[dest * N + row + j] = bfloat(even);
                out[dest * N + row + j + 1] = bfloat(odd);
            }
        }
    }
}
