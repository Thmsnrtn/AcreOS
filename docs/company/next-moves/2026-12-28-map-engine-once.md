## 2026-12-28 — Opening a map downloads the map engine once

**What was wrong.** The map software comes in three parts: one for the page, one for the background worker that prepares the map, and a large part both of them use. Our build put that shared part in the output twice, so everyone who opened a map downloaded about 465 KB they already had. It also filled the app's size budget: a rental change with nothing to do with maps failed its Build check because the total had reached the limit.

**What changed.**

- The worker is now built together with the page, and both load the same shared file.
- The code that draws elevation contours loads when someone turns contours on, not with every map.
- The customer app went from about 7,514 KB to 7,075 KB. The size limit went down with it, from 7,514 KB to 7,200 KB, and the special allowance for the map file is gone because that file now fits the normal limit.
- A new test builds the real map engine with the real build settings and checks that the shared part comes out in one file, that the worker loads that file and nothing from the page, and that contours stay separate.

**Proof.** Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest. A full production build passes the size checks for both apps and the check that map code loads only on map pages. In Chromium, a map made from the built files drew a shape that only the worker can prepare, under a content policy with the same worker rule as the live one. The server sent the shared file once per visit. With the worker blocked, the same map never drew, so the check can fail. Five deliberate breaks, one per rule, were all caught by the tests.

**Left open.**

- The worker now needs a browser that can load worker files with imports: Chrome 80, Safari 15 or Firefox 114 and later. MapLibre's own worker file has the same need. On an older browser the map would stay blank.
- Maps were not opened in Safari or Firefox, or against the live map tiles.
