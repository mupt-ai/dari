for (short i = 0; i < TM; ++i)
    for (short j = 0; j < TN; ++j) {
        auto frag = sums.frag_at(i, j);
        for (short p = 0; p < 8; p += (ACT ? 2 : 1)) {
            auto off = BaseNAXFrag::get_coord(p);
            uint rr = row + tm + i * 16 + off.y, cc = col + tn + j * 16 + off.x;
            if (rr < stop) {
                if constexpr (ACT) {
                    float g = float(bfloat(frag[p])), u = float(bfloat(frag[p + 1]));
                    y[(rr * N + cc) / 2] =
                        bfloat((4.f * tanh(g * .25f) / (1.f + exp(-g))) * (25.f * tanh(u / 25.f)));
                } else
                    y[hot[rr] * N + cc] = bfloat(frag[p]);
            }
        }
    }
