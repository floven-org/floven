# Journey metrics

Use `@floven/sdk/metrics` to measure behavior over time from a binding's stored events. For example, this funnel counts the sessions that viewed a product and then added that same product to a cart within 30 minutes.

```ts
import { analytics, events, funnel } from '@floven/sdk/metrics'

const shop = events(shopChannel)
const productFunnel = funnel([shop.product_view, shop.cart_add], {
  by: 'sessionId',
  same: 'productId',
  within: '30m',
})

const rows = await analytics(binding).query(productFunnel).last('30d').run(store)
```

All journey builders accept `by`, the stored event property that identifies a subject, and optional `same`, a second property that must agree across that subject's events. With both properties set, each distinct pair is a subject. Missing or empty identity properties exclude an event. A selector can restrict the events that qualify for a step, for example `shop.product_view.where({ device: 'mobile' })`.

Journeys are evaluated independently within each segment, time bucket, and comparison period. Use a query range and bucket that cover the behavior you want to observe. By default, steps within a subject follow event time and then event ID when timestamps match. Each ordered step uses a separate event. Duration limits include the endpoint.

| Metric | What it measures | Row value |
| --- | --- | --- |
| `funnel(steps, { by, within })` | Subjects who reached each successive step in order, within the duration from a qualifying first step. Each subject counts once per step. Intervening events may occur. | Counts in step order |
| `sequence(steps, { by, within })` | Subjects who completed all the steps under the funnel rules. | Count |
| `timeBetween(start, end, { by, within })` | For each subject, the time from its first start to the first following end. The mean includes only pairs within the duration. | Mean milliseconds, or `null` when no pair qualifies |
| `paths(steps, { by, limit })` | Each subject's full ordered list of selected event names, including repeats. Paths are ranked by subject count, then by path. The limit defaults to 10. | `[[eventNames, subjectCount], ...]` |
| `retention(start, back, { by, after })` | Fraction of subjects with a return at or after the duration from their first start. A subject qualifies for the denominator when its return threshold precedes the observation cutoff. | Fraction from 0 to 1, or `null` when no subject qualifies |
| `stickiness(event, { by })` | Distinct calendar dates (UTC by default, or the selected `.timezone(...)`) with a matching event, averaged across subjects who had at least one. | Mean active days |
| `frequency(event, { by })` | Number of matching events, averaged across subjects who had at least one. | Mean events per subject |
| `cohort(event, { by })` | Subjects grouped by the calendar date (UTC by default, or the selected `.timezone(...)`) of their first matching event in the selection. | `[[date, subjectCount], ...]` in date order, with dates formatted as `YYYY-MM-DD` |
| `lifecycle(event, { by, window })` | Counts based on activity in two adjacent windows and any earlier activity in the selection. The current window ends at the observation cutoff. | `[active, new, returning, resurrected, lost]` |
| `attribution(touch, convert, { by, field, model, within })` | Credit by touch property value for each conversion that follows eligible touches within the duration. | `[[fieldValue, credit], ...]` ordered by credit descending, then by field value |

In lifecycle results, `active` means the subject matched in the current window. `new` means its first match in the selection was in the current window. `returning` means it matched in both windows. `resurrected` means it matched in the current window and before the previous window, with no match in the previous window. `lost` means it matched in the previous window and had no match in the current window. Include earlier history in the query range to distinguish new from resurrected subjects.

In attribution, each conversion distributes one unit of credit. The `first` model assigns it to the earliest eligible touch, and `last` assigns it to the latest. The default is `last`. The `linear` model divides the credit equally among eligible touch events, so repeated touches with the same value contribute multiple shares. Touches lacking `field` are excluded. A conversion without an eligible touch contributes no credit.

A group with no qualifying identity and event matches produces no row. Attribution also omits groups without credited conversions.

## Order actions in the same millisecond

An event ID gives a repeatable tie-break, but a random UUIDv4 cannot tell which action happened first. UUIDv7 embeds creation time and still allows random order within one millisecond.

For `funnel` or `sequence`, declare a required unprotected integer property such as `position: prop.int({ min: 0, max: 1000000 })` on every step. Assign increasing numbers in the app when actions occur, using one counter per session across steps. Persist the number with the event for retries.

```ts
const ordered = funnel([shop.product_view, shop.cart_add], {
  by: 'sessionId',
  same: 'productId',
  within: '30m',
  orderBy: 'position',
})
```

Event time still comes first. Ties use ascending numeric position, then event ID. Delivery order has no effect. Historical events without a stored position sort after numbered events in the same millisecond and use ID order among themselves. Prefer a query range where every step carries the counter. Omit `orderBy` to keep the original ordering.

## Verify the rows that feed a journey

Run synthetic examples through the binding's event validation, retention, and row mapper before relying on the stored properties in a metric. Each `expected` object describes the complete stored property map, including booleans and numbers as strings.

```ts
import { verifyRows } from '@floven/sdk/metrics'

const result = await verifyRows(binding, [{
  input: {
    id: 'fixture-cart-1',
    event: 'cart_add',
    occurredAt: '2026-01-01T12:00:00Z',
    properties: { sessionId: 'fixture-session', productId: 'fixture-product', inStock: false },
  },
  now: '2026-01-01T12:01:00Z',
  expected: { sessionId: 'fixture-session', productId: 'fixture-product', inStock: 'false' },
}])
```

The verifier prepares and replays each fixture in memory. For a shared table it also prepares the same event under a second app so it can verify the app-owned storage key. Repeated fixtures with the same ID and occurrence time must agree on the event name and expected properties.

The result includes `passed`, the number of fixture `deliveries`, the `unique` count of input ID and normalized occurrence-time pairs per binding, and the zero-based `mismatches` indexes. Conflicting expectations flag every entry for that key.
