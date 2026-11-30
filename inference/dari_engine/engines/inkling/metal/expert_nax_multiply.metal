NAXTile<bfloat, TM, TK> ar;
NAXTile<bfloat, TN, TK> br;
ar.template load<bfloat, BK + 8, 1>(A + tm * (BK + 8));
br.template load<bfloat, BK + 8, 1>(B + tn * (BK + 8));
tile_matmad_nax(sums, ar, metal::bool_constant<false>{}, br, metal::bool_constant<true>{});
