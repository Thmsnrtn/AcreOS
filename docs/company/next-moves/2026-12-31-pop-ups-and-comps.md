## 2026-12-31 — A failed action says why in plain sentences, and the phone's Comps button goes to the comparables

**What was wrong.** A refused AI offer read "400: There is no price to work from… then try again.. No credit charged." About 380 screens hand an error's own message to a pop-up, and that message starts with its code. Pax asked for the same offer said only that something broke on our side, when the property was missing a price. And on a phone, Comps opened the right tab nearly a full screen below the fold.

**What changed.**
- **Pop-ups:** the code in front and the doubled full stop are removed where the pop-up is drawn, so every screen gets it and a new one can't bring it back. The same code is gone from the messages shown on the page itself: the Leads and Deals lists, a call, a bulk delete, a lead import, an inspection, an assignment contract, an underwriting or flip decision, and a question in the ⌘K menu.
- **Offers:** Pax gives the reason and what to add. A search for sales that didn't finish is no longer called "no comparable sales were found". A property with no location says so and asks for its latitude and longitude.
- **Comps on a phone:** the page scrolls to the Comparables tab.
- **Tests asked for by the audit of the previous change:** a lead at exactly 80 is told to the team and one at 79 is not; the offer page shows each of the three places its value can come from.

**Proof.** New tests drive the real pop-ups, pages and offer service. Twenty-one deliberate breaks each fail a test. The tests around it: 3091 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Text a screen draws itself from an error, rather than in a pop-up, isn't tidied for it. The customer screens found doing this are fixed; the founder's own screens still show the code.
- The scroll was tested without a real browser.
