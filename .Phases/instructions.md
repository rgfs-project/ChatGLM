When you rebuild the chat view, implement these two behaviours.

Thinking label
- While reasoning streams and before any answer text, the reasoning <details> summary reads "Thinking". It stays collapsed by default; opening it shows the live reasoning in the existing .reasoning-body style.
- The summary text is var(--text-secondary)-style grey with a soft bright band sweeping across only the letters, left to right, looping, never reversing. Do it in CSS: a linear-gradient (grey, primary text colour, grey) with background-size about 250%, background-clip: text, color: transparent, animating background-position from right to left over about 1.4s, linear, infinite. No box, background or glow around the text. Use theme tokens so it works in light and dark.
- No animation when the user's reduced-motion setting is on or prefers-reduced-motion matches: plain grey text.
- On the first answer token, stop the animation and show "Thought for Ns" from thoughtLabel(). Collapse it if it was open.
- CSS only, no inline styles or new scripts, so the strict CSP still holds.

Sending and scrolling (push up)
- On send, scroll the user's message to the top of the transcript with smooth scrolling (instant under reduced motion).
- After the last turn, add a spacer: transcript height minus the user message and the live reply, never below 0. As the reply grows the spacer shrinks, so nothing on screen moves.
- Do not follow streaming text. Once the reply is taller than the view it keeps going below the fold. Keep the existing "jump to latest" button for that.
- Opening or closing the reasoning must not make the view jump.

Keep the accessibility rules in the README: the stream announcer, keyboard use and WCAG 2.2 AA contrast. Add tests for the spacer maths and the Thinking to Thought label switch, and keep the existing tests passing.