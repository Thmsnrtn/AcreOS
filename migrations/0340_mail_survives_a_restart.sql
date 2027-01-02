-- 0340 — a mailing caught by a restart carries on where it stopped.
--
-- A mailing that was being sent when the worker stopped read "leaving now" for
-- good: nothing picked it up, it could not be cancelled, and nobody was told.
--
-- 1. When the worker last touched a mailing it is sending. Older than fifteen
--    minutes means no worker is on it, and the next run takes it over.
-- 2. When a piece was handed to the mail provider. Set just before the call, so
--    a piece that has this and is still 'pending' is the one whose answer was
--    lost: it may be printed, and is never sent a second time on a guess.
-- 3. A pre-paid piece that cost RangeMeridian nothing (it went out on the
--    customer's own account). Kept with the piece, so its share comes back even
--    when another run ends the mailing.
ALTER TABLE "mail_shipments" ADD COLUMN IF NOT EXISTS "sending_since" timestamptz;
ALTER TABLE "mail_shipment_pieces" ADD COLUMN IF NOT EXISTS "handed_over_at" timestamptz;
ALTER TABLE "mail_shipment_pieces" ADD COLUMN IF NOT EXISTS "unbilled" boolean NOT NULL DEFAULT false;
