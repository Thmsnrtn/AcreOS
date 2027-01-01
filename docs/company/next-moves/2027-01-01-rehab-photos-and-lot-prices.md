## 2027-01-01 — A rehab photo can be opened, retagged and removed, and a lot price must be above $0

**What was wrong.**

- A rehab photo was a small square. It couldn't be opened full size, moved to another tag or removed, so one put up by mistake stayed.
- A photo with no caption was called "Photo", and the day it was added read as the day it was taken.
- Locking lot prices accepted a typed price of $0 or less when it was sent outside the screen.
- On the contractors page, "Take back" a payment asked its question behind the payments window, so it could not be answered. A question asked from inside any window had the same fault.
- A member who can only look at lot pricing still had the "Add rule" and remove buttons. Nothing they did there could be saved.
- In the blind-offer wizard, the offer picked for one parcel stayed picked after the county or acreage was changed to another's.

**What changed.**

- Pressing a rehab photo opens it full size, with its tag to change and a button to remove it. Removing asks first, and deletes the stored file with the record. If the file can't be deleted, the photo stays.
- A photo goes by its caption, or else its file's name, and its date reads "Added".
- A lot price of $0 or less is refused with "Enter a price above $0.", and nothing is written.
- The shared confirm box opens on the same layer as windows, so a question always shows on top of the window that asked it. An audit found this by driving the photo screen in a real browser, and tried the same change there on a wide screen and two phone sizes.
- The rule buttons are hidden for a member who can only look.
- The wizard goes back to the recommended offer when the land changes, and keeps the choice when it doesn't.
- Tests were added for rules already in place: which sales are kept when there are too many, the break-even price when costs take all of it, the low figure of a simulation, taking consent off a lead, and which of a seller's details the AI dossier reads.

**Proof.** Each new rule was broken on purpose, 29 ways, and a test caught every one. The tests around it: 1631 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- There is no undo for a removed photo.
- The day a photo was taken isn't read from the file.
- Removing a file was not tried against a live store.
