// Mix each verified row's eight routed expert rows, then apply the causal four-tap FIR and the
// residual, as the separate mix, static FIR and add would. Each thread walks four channels down
// all L rows, carrying the FIR's three previous mixed rows in registers.

uint col = thread_position_in_grid.x;
const device bfloat4 *rows = (const device bfloat4 *)expert;
float4 h0 = float4(((const device bfloat4 *)prior)[col]),
       h1 = float4(((const device bfloat4 *)prior)[DV + col]),
       h2 = float4(((const device bfloat4 *)prior)[2 * DV + col]);
float4 tap[4];
for (uint j = 0; j < 4; j++)
    for (uint c = 0; c < 4; c++)
        tap[j][c] = float(w[(col * 4 + c) * 4 + j]);
for (uint token = 0; token < L; token++) {
    // A row past the live ones read no expert: its routes hold nothing to mix.
    float4 acc(0);
    for (uint i = 0; i < 8 && token < live[0]; i++)
        acc += float4(rows[(token * 8 + i) * DV + col]) * coeff[token * 8 + i];
    bfloat4 z = bfloat4(acc);
    ((device bfloat4 *)mixed)[token * DV + col] = z;
    float4 a = fma(h0, tap[0], float4(0));
    a = fma(h1, tap[1], a);
    a = fma(h2, tap[2], a);
    a = fma(float4(z), tap[3], a);
    float4 y = float4(bfloat4((float4(bfloat4(a)) + float4(z)) * .4472135955f));
    ((device bfloat4 *)out)[token * DV + col] =
        bfloat4(y + ((const device float4 *)res)[token * DV + col]);
    h0 = h1;
    h1 = h2;
    h2 = float4(z);
}
((device bfloat4 *)history)[col] = bfloat4(h0);
((device bfloat4 *)history)[DV + col] = bfloat4(h1);
((device bfloat4 *)history)[2 * DV + col] = bfloat4(h2);
