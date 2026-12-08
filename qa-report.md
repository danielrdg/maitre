# Promo video QA

No problems in 3268 frames.

| Check | Measured | Result |
| --- | --- | --- |
| duration 50-60 s | 54.47 s | ok |
| audio peak under -1 dBFS | -4.3 dBFS | ok |
| per-second RMS jumps up to 6 dB | largest 3.9 dB | ok |
| silence gaps (-50 dB, 0.4 s) | 0 | ok |
| black frames | 0 | ok |
| frozen stretches (0.5 s) | 0 | ok |
| flashes | 0 | ok |
| text and overlays inside the 6% safe margin, none across a panel edge | 14419 boxes | ok |
| figures with a tag wholly in or out of the frame | 6156 boxes | ok |
| name tags whole | 3594 tags, 9 names | ok |
| name tags not overlapping or covered | 3594 tags | ok |
| no unfilled values |  | ok |

Tags read on screen: `nota-fiscal`, `pix`, `login`, `Orquestrando 3 subagentes`, `↳ leitor · login`, `↳ revisor · login`, `↳ busca · login`, `checkout`, `cadastro · precisa de você`.
