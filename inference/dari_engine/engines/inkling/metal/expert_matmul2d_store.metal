// Each thread stores the outputs it holds: a contraction's in token order, undoing the route sort,
// an expansion's as the activation of its gate and up sums.

for (ushort i = 0; i < sums.get_capacity(); i++) {
    if (!sums.is_valid_element(i))
        continue;
    auto at = sums.get_multidimensional_index(i);
    uint rr = row + at[1], cc = col + PARTS * at[0];
    if (rr >= stop)
        continue;
    if constexpr (ACT) {
        float g = float(bfloat(sums[i])), u = float(bfloat(up_sums[i]));
        y[(rr * N + cc) / 2] =
            bfloat((4.f * tanh(g * .25f) / (1.f + exp(-g))) * (25.f * tanh(u / 25.f)));
    } else {
        y[hot[rr] * N + cc] = bfloat(sums[i]);
    }
}
