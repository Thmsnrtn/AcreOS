## 2026-12-31 — A bought phone number is the one texts leave from, and Comparables charges once per search

**What was wrong.** A phone number bought in Settings never sent a text. "Set default" set a flag of ours that nothing read, and every text went on leaving from the number saved with the Twilio login. Replies to the new number had nowhere to go. Tapping the bin said "Phone number released" whatever Twilio answered, without asking first, so a number Twilio had refused to release left the list and stayed on the customer's Twilio bill. On a property's Comparables tab, every character typed in a filter ran a new $0.10 search, and the same search answered from our own copy was charged again. The radius box took 10 miles and the badge said so, but the search never went past 5.

**What changed.**
- Set default makes the number the sender for texts and calls, and points replies to it at the Inbox. Twilio is asked first; if it refuses, the old number stays and the message says why.
- The "Default" badge is on the number texts really leave from.
- A bought number is set up to receive replies when it is bought.
- Releasing a number asks first, and says so when texts go out from it. The number leaves the list only once Twilio has let it go, or no longer has it. Otherwise the message says why, and that Twilio still bills for it.
- If a purchase ends without a clear answer, the customer is told to check Twilio before trying again. It used to say no charge was made, which nobody had checked.
- Comparables searches when Search is pressed. The same search within the hour is free, and so is an empty answer the second time.
- The radius box, the badge and the search all stop at 5 miles.

**Proof.** `orgPhoneNumbers.test.ts` drives the real routes and the real sender lookup with Twilio's answers stubbed; `paidSearchAndNumberScreens.test.tsx` uses both screens; `compsChargesOnlyASuccessfulLookup.test.ts` runs the real search twice. Fifteen deliberate breaks were each caught. The tests around it: 1946 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Not tried against a real Twilio account.
- A new sending number needs its own text-message registration before US texts go out. The screen says where to check; nothing registers it.
- Calls to a bought number are not answered or forwarded.
- Numbers bought before this change get their reply address when they are next set as default.
- The other buttons in the property window that look up comparables still charge each time they run a new search.
