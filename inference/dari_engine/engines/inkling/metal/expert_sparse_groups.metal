// A SIMD group covers 32 output channels and either one or two 16-route fragments.
// Gather the activations and unpack the weights directly into the accelerator's
// fragment layout. A second row fragment reuses the first fragment's weights.
using namespace mlx::steel;
const int tm = 0, tn = 32 * sg;
const short2 xy = BaseNAXFrag::get_coord();
constexpr bool fp8 = SPARSE_FP8;
constexpr int bits = fp8 ? 8 : 4, group_size = fp8 ? 32 : 16;
const float gain = fp8 ? 1.f : gs[e] / 2688.f;
const device uchar *weights = (const device uchar *)b;

auto project = [&](auto height) {
    constexpr short TM = decltype(height)::value, TN = 2, TK = 2;
    NAXTile<float, TM, TN> sums;
    sums.clear();
    uint source[TM][2];
    for (short i = 0; i < TM; ++i) {
        for (short h = 0; h < 2; ++h) {
            uint rr = row + 16 * i + xy.y + 8 * h;
            // Invalid lanes read row zero; the bounded store discards their results.
            source[i][h] = rr < stop ? (ACT ? hot[rr] / 8 : rr) * K : 0;
        }
    }
    for (uint k = 0; k < K; k += 32) {
        NAXTile<bfloat, TM, TK> ar;
        NAXTile<bfloat, TN, TK> br;
        #pragma clang loop unroll(full)
        for (short z = 0; z < 2; ++z) {
            uint kk = k + 16 * z + xy.x;
            #pragma clang loop unroll(full)
            for (short h = 0; h < 2; ++h) {
                for (short i = 0; i < TM; ++i) {
                    bfloat4 v = *(const device bfloat4 *)(a + source[i][h] + kk);
                    for (short c = 0; c < 4; ++c)
                        ar.frag_at(i, z)[4 * h + c] = v[c];
                }
                #pragma clang loop unroll(full)
                for (short j = 0; j < TN; ++j) {
                    uint oc = e * N + col + tn + 16 * j + xy.y + 8 * h;
                    float scale = float(dequantize_scale<bfloat, group_size>(
                                      sc[oc * (K / group_size) + kk / group_size])) * gain;
                    uint packed = fp8 ? *(const device uint *)(weights + oc * K + kk)
                                      : *(const device ushort *)(weights + (oc * K + kk) / 2);
                    for (short c = 0; c < 4; ++c) {
                        uchar code = uchar(packed >> (c * bits));
                        br.frag_at(j, z)[4 * h + c] = bfloat(scale * Dequantize<bits, float>{}(code));
                    }
                }
            }
        }
        tile_matmad_nax(sums, ar, metal::bool_constant<false>{}, br, metal::bool_constant<true>{});
    }
    SPARSE_STORE
};
if (stop - row <= 16)
    project(metal::integral_constant<short, 1>{});
else
    project(metal::integral_constant<short, 2>{});
