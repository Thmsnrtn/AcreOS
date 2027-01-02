## 2026-12-30 — Finance opens on the notes a lender bought

**What was wrong.** A note investor whose notes were all bought opened Finance to "$0 outstanding, 0 of 0 performing", four more zeros, and "No acquired notes yet". The five notes they had were counted in one small card in between, with no way to open them. Those zeros are true of the other book, the loans a lender writes, but nothing on the page said so.

**What changed.**
- When every note was bought, the acquired book leads the page, the zeros over it are gone, and the empty loan list says where the acquired notes are and opens them.
- The acquired book card has a button to the notes, for everyone who sees it.
- A lender with both kinds is told which notes the headline figures count.
- The loan list does not call itself empty until both books have answered.
- The two books are still never added together.

**Proof.** `financeLeadsWithTheAcquiredBook.test.tsx` mounts the real page for four mixes of the two books. The page was opened in a running copy of the app at phone width with five acquired notes. Ten deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The acquired book card has four figures. Yield, aging and payments by month for that book are on its own pages.
