## 2026-12-28 — A person's data export includes what they wrote to Pax

**What was wrong.** When someone asks for a copy of their data, the file listed their Pax chats by title and date but left out what they had written in them. The person got a list of chats with nothing inside.

**What changed.**

- Each chat in the export now carries the messages that person wrote, in order, with the time of each (`messagesThePersonWrote`).
- Pax's replies stay out. They can repeat what the organization holds about other people, and the export already leaves other people's records out for the same reason.
- The register of what an export covers names the messages table and says which messages are included. Deleting the person's data already removed them, with the chat they belong to.

**Proof.** The privacy drill (`dsarDrill.realdb.test.ts`) now writes a chat with two questions and a reply, plus a colleague's chat, and runs the real export and erasure on a real database. The two questions are in the file, the reply and the colleague's question are not, and the messages are gone after erasure. Three deliberate breaks were each caught. A fourth, dropping the person from the message query, changes nothing in the file, because messages are only placed in that person's own chats.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Whether Pax's replies should be included as well is a question for the founder and a lawyer.
