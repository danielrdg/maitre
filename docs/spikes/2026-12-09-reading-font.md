# Spike: a pixel font for the room panel's reading text

Date: 09-12-2026. Linux, headless Chrome through `puppeteer-core`.

The question: the Conversation tab and the LAST STEPS list of the room panel have used `--font-read` (system sans) since PR #71, because Pixelify Sans was hard to read at length. Is there a pixel font that reads as well, so those two surfaces can keep the maître look?

**Answer: no.** None of the candidates reads as well as the system sans at 14, 15 or 16 px. The lounge is unchanged.

## Method

- One comparison page, one card per font, with the same text in each: a three-line Portuguese reply with accents and capitals (`ÁÉÍÓÚ ÃÕ Ç ü à ê ô`), six LAST STEPS lines with commands, paths and a URL, a line of code and URL punctuation, and the alphabet with `Il1 O0o`.
- The panel's colours (`#24100b` on `#1a0b07`) and line heights (1.5 for the reply, 1.45 for the list, from `lounge/style.css`). One render each at 14, 15 and 16 px; the panel uses 15 px.
- Every font was loaded from a local file and checked with `document.fonts` before the screenshot.
- Glyph coverage was read from each file's character map with `fc-query`, for `ã õ ç á é í ó ú â ê ô à ü`, their capitals, the digits and ``/ \ : . , ; - _ ~ ` ' " ( ) [ ] { } < > = + * & % $ # @ ! ? | ^``.
- Limit of the page: the small tool line under the reply (`Read: /home/…`) stayed in the system font in every card. The six LAST STEPS lines carry paths in each candidate's font.

## Coverage

Every candidate has every character listed above: Pixelify Sans (the copy in `lounge/fonts/`), VT323, DotGothic16, Jersey 10, Jersey 15, Jersey 20, Tiny5, Departure Mono, Monocraft, and Silkscreen as a reference. Coverage does not decide anything here.

## What the renders show

| Font | Verdict |
|---|---|
| System sans (`--font-read`) | The baseline. Clear word shapes, accents and capitals distinct, short wraps. |
| Pixelify Sans | The most readable pixel font, but accents on `ã õ ç` are small and crowded, letters sit close, and the list wraps more. |
| DotGothic16 | Readable, but wide: the reply and the list wrap more, and `l`, `I` and `1` look alike. |
| VT323 | Very small x-height at these sizes; a paragraph is dense and hard to scan. |
| Jersey 10, 15, 20 | Condensed and heavy; accents run into the letters. Jersey 10 is the hardest to read. |
| Tiny5 | Thin strokes; many letters look alike. |
| Departure Mono, Monocraft | Monospace: a paragraph gets long and wraps a lot; accents are small. |
| Silkscreen | Capitals only, so it cannot carry prose. |

Going from 14 to 16 px helps every pixel font a little and changes none of the verdicts.

## Renders

- [14 px](2026-12-09-reading-font/compare-14px.png)
- [15 px](2026-12-09-reading-font/compare-15px.png) (the panel's size)
- [16 px](2026-12-09-reading-font/compare-16px.png)
