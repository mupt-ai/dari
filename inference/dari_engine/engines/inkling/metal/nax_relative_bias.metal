if (LOCAL || (kb + 1) * BK > int(tid.x) * BQ + OFF - 1024) {
    for (short ik = 0; ik < TK; ++ik) {
        thread auto &fg = Stile.frag_at(0, ik);
        for (short ii = 0; ii < stile_t::kFragThrRows; ++ii) {
            int qr = int(tid.x) * BQ + tm + sm + ii * stile_t::kFragRowsJump;
            for (short jj = 0; jj < stile_t::kFragThrCols; ++jj) {
                int lag = qr + OFF - (kb * BK + ik * kU + sn + jj),
                    loc = ii * stile_t::kFragThrCols + jj;
                if (qr < QL && uint(lag) < 1024)
                    fg[loc] += M_LOG2E_F * float(rel[qr * rel_strides[2] + tid.y * rel_strides[1] +
                                                     lag * rel_strides[3]]);
                else if (LOCAL)
                    fg[loc] = Limits<float>::finite_min;
            }
        }
    }
}
