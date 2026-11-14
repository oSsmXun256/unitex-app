/**
 * Preview revalidation coordinator (framework-free, unit-tested in
 * tests/import-revalidate.test.js and used by app/public/js/import-page.js).
 *
 * Guarantees:
 * - fail-closed: a failed revalidation never clears the dirty set, so rows
 *   whose latest edits are unverified keep blocking registration.
 * - no stale overwrite: every send captures a (epoch, revision) ticket.
 *   Any edit bumps the epoch and any newer send bumps the latest revision,
 *   so an older response that arrives late is reported as `obsolete` and the
 *   caller must not apply it.
 */
export function createRevalidationCoordinator() {
  let epoch = 0;
  let latestSent = 0;
  let nextRevision = 0;
  const dirty = new Set();

  return {
    /** Indexes with unverified edits. Read-only view for gating UI. */
    dirty,
    /** Mark an index dirty. Any in-flight request becomes obsolete. */
    markDirty(index) {
      dirty.add(index);
      epoch += 1;
    },
    /** Drop an index (e.g. row removed) and obsolete in-flight requests. */
    drop(index) {
      dirty.delete(index);
      epoch += 1;
    },
    /** Full reset (e.g. fresh preview render). */
    reset() {
      dirty.clear();
      epoch += 1;
      latestSent = 0;
    },
    /**
     * Capture a ticket for one send. The caller performs the async request
     * itself (fetch/AbortController stay in UI code) and then asks
     * isCurrent(ticket) before touching any state.
     */
    begin() {
      const ticket = { epoch, revision: ++nextRevision };
      latestSent = ticket.revision;
      return ticket;
    },
    /** True only if no newer edit and no newer send superseded the ticket. */
    isCurrent(ticket) {
      return (
        !!ticket &&
        ticket.epoch === epoch &&
        ticket.revision === latestSent
      );
    },
    /** Clear dirty flags for indexes covered by an applied response. */
    applySuccess(indexes) {
      for (const index of indexes ?? []) dirty.delete(index);
    },
  };
}
