## 2026-12-28 — Uploaded pictures keep only what draws them

**What was wrong.** The upload check removed the main note a phone writes into a JPEG. It did not look at every other part of the file, and PNG and WebP pictures were stored as they came.

**What changed.**

- The check now keeps a list of what is needed to draw a picture and drops the rest, for JPEG, PNG and WebP. Before, it kept a list of what to drop.
- What stays: the picture, its color profile, see-through parts, animation, and which way up it goes (written back alone).
- Nothing after the end of a picture is kept. The short video some phones attach goes with it, and so does the extra brightness layer. The picture itself is unchanged.
- `imagePipeline.ts` uses the same function when `sharp` cannot read a file.
- Unrelated test fix: the data-export tenant check in `dsarDrill.realdb.test.ts` compared a bank mandate's number with payment attempts as well, which are numbered separately, so it could fail by chance.

**Proof.** `photosStayUpright.test.ts` hides details in every such place, sends each file through the real upload check, and compares the pixels before and after. 1,800 damaged or cut-short files never break it. A 20 MB file made of tiny pieces takes about a second and a half, and photo uploads are capped at 10 MB. 23 deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Pictures already stored are not rewritten.
- GIF and BMP pictures, and pictures inside a PDF, are stored as they come.
