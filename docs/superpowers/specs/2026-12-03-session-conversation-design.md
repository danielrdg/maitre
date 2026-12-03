# Reading a session's conversation in the lounge (addendum to M6)

Approved by the owner 03-12-2026, after looking at three mockups (docs/mockups/conversation-options.html): option B, the side drawer, plus option C's tool steps.

## Why
In the owner's real check, the panel showed only "last steps" and "last reply", in the pixel font and in a small box. That was hard to read, and there was no way to follow a session's conversation from the lounge.

## What
- Sessions get the same Details | Conversation tabs as rooms. The Conversation tab shows the session's turns, newest last: your words, Claude's words and, in between, one muted line per tool call (`↳ Read path`, `↳ Bash cmd…`). The turns are read locally from the session's own transcript; nothing leaves the machine.
- While the Conversation tab is open, the panel becomes a full-height drawer on the right, 38% of the width with a 380 px minimum. Below that width it takes the whole screen. The building stays visible and live on the left, and clicking another figure switches the drawer to that session. Rooms get the same drawer.
- Readability: conversation text, last reply and last steps use the system sans at 15 px or more. The pixel font stays for titles, labels and chips.
- A pending prompt for that session is pinned just above the message field, with its buttons, so you can read the context and answer in one place.
- The message field lives at the foot of the Conversation tab. A note under it says how the message arrives. The delivery path is decided by the follow-up spike (docs/spikes/2026-12-03-follow-up-as-user.md): the field shows only where a message arrives as the user's own typing; elsewhere the note says "answer in the app".
- The view updates on each session event while the tab is open.

## Approaches considered
- A, a wide panel over the floor: the smallest change, but it covers most of the building.
- B, the side drawer: chosen. You can read, and still see other figures go red.
- C, a reading mode: the best for long reads, but it hides the building. Its tool steps were kept.

## Constraints
- Same caps and text filtering as the room conversation route (`safeBody`, tail bytes). Render with `textContent` only.
- The route answers only for a session the store knows and the registry lists as live. The transcript is found through the registry facts, never through a path a client sends. `isSessionId` runs before any path.
- en and pt-BR for every new string.
