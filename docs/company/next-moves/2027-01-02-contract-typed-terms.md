## 2027-01-02 — A contract is marked only when the deal moved on, and a deleted deal's papers stay put

**What was wrong.** A contract was compared with its deal value by value, so one that had been filled in by hand was marked as soon as it was made: "The deal now says" when nothing on the deal had changed. A closing date typed as 3/1/27 was read as the year 27. Every such contract asked a question before it was sent, and a question that always comes gets clicked away. Separately, a draft could be sent for signature after its deal was called off or deleted, and nothing said so.

**What changed.**
- When somebody types a price, closing date, or seller's name or address over the deal's while making a document, the document also keeps what the deal said then. It is marked once the deal says something else.
- A year of two digits is this century. Commas, full stops, capitals and spacing are not a difference in a name or address.
- Sending a draft for a deal that was called off asks first: a release is signed after a deal is called off, so it can still go out on a yes.
- Nothing can be sent for signature on a deleted deal. That includes one deleted while the draft is being sent.

**Proof.** Real routes and a real database for the marks, the question and the refusal, with a deal deleted at the moment of sending; the real dialog for the question. Thirteen deliberate breaks were each caught. The tests around it: 1472 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A price mistyped while making a contract is not pointed out.
- A document made before this keeps no record of what the deal said, so one with typed values can still be marked.
