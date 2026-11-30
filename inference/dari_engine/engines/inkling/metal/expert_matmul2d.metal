// The tile's product through Metal's matmul2d, which M5 and later GPUs run on each core's matrix
// accelerator. Gate and up rows of the weights interleave, so expansion multiplies them as two
// products of half the outputs: a thread then holds both sums of an output it stores.

constexpr int PARTS = ACT ? 2 : 1;
constexpr auto descriptor = matmul2d_descriptor(BM, BN / PARTS, BK, false, true, false,
                                                matmul2d_descriptor::mode::multiply_accumulate);
matmul2d<descriptor, execution_simdgroups<WM * WN>> product;
using Panel = tensor<threadgroup bfloat, dextents<int, 2>, tensor_inline>;
Panel rows(A, dextents<int, 2>{BK, BM}, array<int, 2>{1, BK + 8});
Panel gates(B, dextents<int, 2>{BK, BN / PARTS}, array<int, 2>{1, PARTS * (BK + 8)});
Panel ups(B + BK + 8, dextents<int, 2>{BK, BN / PARTS}, array<int, 2>{1, PARTS * (BK + 8)});
auto sums = product.template get_destination_cooperative_tensor<Panel, Panel, float>();
auto up_sums = product.template get_destination_cooperative_tensor<Panel, Panel, float>();
for (ushort i = 0; i < sums.get_capacity(); i++)
    sums[i] = up_sums[i] = 0;
