using namespace mlx::steel;
constexpr short TM = BM / WM / 16, TN = BN / WN / 16, TK = BK / 16;
static_assert(TM >= 1 && BK == 32 && (TN % 2 == 0 || (TN == 1 && TM % 2 == 0)));
const short tm = (sg / WN) * (BM / WM), tn = (sg % WN) * (BN / WN);
NAXTile<float, TM, TN> sums;
sums.clear();
