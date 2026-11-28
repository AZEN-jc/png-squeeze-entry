# PNG squeeze — make.fun entry

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG optimizer for the `png-squeeze-01-run-20261127` competition:
reads 8 screenshots (1280×720 RGBA PNG) from `/input/i001..i008/image.png`
and writes losslessly recompressed PNGs to `/output/<id>/image.png`.

## How it works

- **Own PNG decoder** (`main.ts`): full unfiltering, all colour types → RGBA.
  No dependencies, only Node built-ins.
- **Colour-type screening**: per image, tries palette by count and by
  luminance (≤256 colours, with tRNS for alpha), grey / grey+alpha,
  RGB, RGBA, plus a tRNS key when every pixel is opaque or one exact
  transparent value. Each form is weighed with its PLTE/tRNS chunk bytes.
- **Filter screening**: fixed filters 0–4, per-row minimum-sum and
  fewest-distinct-pairs heuristics, and per-row brute force (each filter
  weighed by zlib level 4 over the row with the previous 32 KiB as
  dictionary). Brute force is used on the narrow palette/grey streams,
  where it pays; on wide RGB/RGBA streams it costs seconds for no
  measured gain. Every candidate is screened by its actual zlib level 6
  size; the winner is re-compressed at level 9.
- **Final stream**: zlib level 9, plus `Z_FILTERED` and `Z_RLE` strategy
  variants, plus a custom optimal-parse DEFLATE encoder (`deflate.ts`,
  zopfli-style: hash-chain LZ77 with lazy matching, one dynamic-programming
  optimal-parse pass, dynamic/fixed/stored Huffman blocks, 1 MiB blocks,
  short hash chain). Whichever stream is smallest for that image wins.
- **Deterministic**: fixed work only — no clock, no environment reads, no
  randomness. The grader's L1 regrade reproduces the outputs byte for byte.

## Practice results (official `grade-local`)

| instance | theme | bytes | scale_bytes | points |
|---|---|---|---|---|
| i001 | flat | 12,496 | 13,547 | 718.4 |
| i002 | rich | 51,852 | 55,063 | 705.5 |
| i003 | alpha | 102,248 | 107,892 | 701.5 |
| i004 | grey | 102,604 | 110,521 | 714.4 |
| i005 | flat | 16,552 | 18,669 | 742.3 |
| i006 | rich | 173,174 | 185,295 | 710.3 |
| i007 | alpha | 60,935 | 64,285 | 701.4 |
| i008 | grey | 24,897 | 26,807 | 714.2 |

**Score 713,495** (house baseline fixed-paeth: 420,399). All 8 pixels exact.
1-CPU runtime ~45 s of the 60 s wall budget.

## Files

- `main.ts` — decoder, colour/form/filter screening, PNG assembly, driver.
- `deflate.ts` — custom optimal-parse DEFLATE encoder (original code).
- `LICENSE` — MIT.

Run locally with `node main.ts` and `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`
set; grade with the kit's `node cli/makefun.mjs grade-local --kit . --bot . --driver process`.
