# Runbook: Valuations look wrong

**Severity:** P2, product quality

Rewritten 2027-01-01. The earlier version told you to call three `/api/jobs/`
addresses, query a table and read an admin report, none of which exist.

---

## Where a value comes from

`server/services/acreOSValuation.ts`, in this order. Each saved value names its
source in `valuation_predictions.model_version`.

| Account or property | Source | `model_version` |
|---|---|---|
| A house account (landlord, flips) | ATTOM's estimate | `attom_avm` |
| Land with comparable sales | Their price per acre, times the adjustments shown | `hybrid_comps_ml` |
| Land with none, and a trained model is installed | The model | `gbm_model` |
| Land with none, and no model | No value. It says what is missing | none saved |

No trained model ships with the app, so land values come from comparable sales
unless someone installed one. `server/ml` is a separate Python script: nothing in
the app calls it, and it saves a `.pkl` file the app can't read.

---

## Find out which source is off

```sql
SELECT p.state, p.county, v.model_version, count(*) AS values_given,
       round(avg(v.confidence_score)) AS avg_confidence,
       round(avg(v.comparable_count), 1) AS avg_comparables
FROM valuation_predictions v
JOIN properties p ON p.id = v.property_id
WHERE v.created_at > now() - interval '30 days'
GROUP BY 1, 2, 3
ORDER BY values_given DESC;
```

Nothing compares a value with what the property later sold for, so there is no
accuracy figure to read. `server/services/avmFeedback.ts` is a placeholder for it.

## What to do

- **`hybrid_comps_ml`:** look at the sales behind it. They are the public records
  in `transaction_training` and that account's own closed deals. Public records
  arrive with the nightly `county_assessor_ingest` job (23:00 UTC), which has no
  address to call; its runs are in the job health screen.
- **`attom_avm`:** the figure is ATTOM's own. Compare it on their side.
- **`gbm_model`:** remove the model and the app goes back to giving no value where
  there are no comparable sales. It is read from the `GBM_MODEL_JSON` setting, or
  from `server/ml/artifacts/gbm_valuation.json`, once per server start. So a change
  needs a restart, and putting the earlier file back is how you undo one.

---

## If customers were given wrong values

1. List them with the query above, by county and date.
2. Tell them which values were wrong and why. Don't say the model improved unless
   you measured it.
3. Value those properties again at no charge.
