# Promo video QA

No problems in 3268 frames.

| Check | Measured | Result |
| --- | --- | --- |
| duration 50-60 s | 54.47 s | ok |
| audio peak under -1 dBFS | -2.9 dBFS | ok |
| silence gaps (-50 dB, 0.4 s) | 0 | ok |
| black frames | 0 | ok |
| frozen stretches (0.5 s) | 0 | ok |
| flashes | 0 | ok |
| text and overlays inside the 6% safe margin | 11462 boxes | ok |
| name tags whole | 3191 tags, 9 names | ok |
| name tags not overlapping or covered | 3191 tags | ok |
| no unfilled values |  | ok |

Tags read on screen: `nota-fiscal`, `pix`, `login`, `Orquestrando 3 subagentes`, `↳ leitor · login`, `↳ revisor · login`, `↳ busca · login`, `checkout`, `relatorio · precisa de você`.
