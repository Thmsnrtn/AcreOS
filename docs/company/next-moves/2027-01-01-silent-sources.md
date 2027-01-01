## 2027-01-01 — A public source that refuses is "no answer", not "nothing there"

**What was wrong.** A map or government service can refuse a request with an ordinary reply that carries an error. Most property lookups read that reply for results, found none, and recorded "nothing there".

- A parcel near twelve EPA facilities read as none nearby and low risk, and its earlier, correct reading was replaced.
- Soil, elevation, climate, land cover, cropland, farm values, section and township, watershed and USDA field records had the same gap. Cropland and farm values also read a plain outage as an answer, so a lookup where every source was down was marked complete.
- The deal checklist's own flood, wetlands and soil lookups could do the same when the reply named no error.
- Roads, water and population figures had it too: a refusal read as no paved road, no stream gauges, or a place outside every census tract.
- The count of nearby EPA release sites stopped at ten, because it counted the ten that are listed. Highways, bridges and railroads did the same, and road types were read from the first twenty roads only.
- A climate record with blank days counted each blank as 0 degrees.

**What changed.**
- Each lookup now says what an answer from its service must contain. A reply without it counts as no answer: the property keeps its earlier reading and the source is named as not checked. An empty list is still an answer.
- A lookup with two sources uses the second when the first refuses, and says nothing was found only when a source said so.
- Roads and water each ask several services. One that refuses leaves its own part unknown, and the lookup fails only when none of them answers.
- EPA release sites are counted in full, on the property and in Pax's risk summary. So are roads, bridges, railroads and stream gauges.
- Blank climate days are left out of the averages.

**Proof.** Every lookup is run against an empty answer, an error sent as an ordinary reply, an EPA-style refusal, an empty reply and an outage. Four more checks cover the property record on a real database: a pin moved east or west, a pin moved while readings are saved, the source's name on a kept reading, and the Census's "held back" figure. Twenty-six deliberate breaks each fail a test. The road, water, population, climate and cropland parts were added after the first audit; nineteen more deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- None of these services can be reached from here, so the shapes come from their documentation and the code's earlier notes. The first lookups on staging are worth reading.
- "Nothing there" answers stored before this change stay until their 30 days are up or the property is looked up again with a fresh request.
- Storm history is not part of this change.
