const { runWithContext, currentActor } = require('../src/core/context/actor-context');
const { redactFor } = require('../src/core/audit/redact');
const { ACTIONS, REDACT } = require('../src/core/audit/catalogue');
const { _internal } = require('../src/domains/pharmacy/activity/pharmacy-activity.service');

describe('request actor reaches the audit layer', () => {
  const actor = { type: 'pharmacy_user', id: 2, pharmacyId: 2, role: 'MANAGER' };

  it('adds the actor to the context the request-id middleware already opened', () => {
    let seen;
    runWithContext({ requestId: 'r1' }, () => {
      runWithContext({ requestId: 'r1', actor }, () => { seen = currentActor(); });
    });
    expect(seen).toMatchObject({ type: 'pharmacy_user', id: 2 });
  });

  it('never replaces an actor that is already set (outermost wins)', () => {
    let seen;
    runWithContext({ requestId: 'r1', actor }, () => {
      runWithContext({ requestId: 'r1', actor: { type: 'admin', id: 99 } }, () => { seen = currentActor(); });
    });
    expect(seen.id).toBe(2);
  });
});

describe('audit allow-list applies to dotted action values', () => {
  it('keeps the details of pos.sale.created (value), not only POS_SALE_CREATED (name)', () => {
    const { after } = redactFor(ACTIONS.POS_SALE_CREATED, undefined, { receiptNo: 7, totalKobo: 150000, secret: 'x' });
    expect(after).toEqual({ receiptNo: 7, totalKobo: 150000 });
  });

  it('every REDACT entry is reachable through its action value', () => {
    const dead = Object.keys(REDACT).filter((name) => {
      const value = ACTIONS[name];
      if (value === undefined) return false;
      const probe = {};
      for (const k of (REDACT[name].after || [])) probe[k] = 1;
      if (!Object.keys(probe).length) return false;
      return redactFor(value, undefined, probe).after === undefined;
    });
    expect(dead).toEqual([]);
  });
});

describe('activity summaries never print placeholders', () => {
  const shape = (action, after, extra = {}) =>
    _internal.shapeEvent({ id: 1n, occurredAt: new Date(), action, severity: 'info', outcome: 'success', after, ...extra }).summary;

  it('reads well with full details', () => {
    expect(shape(ACTIONS.POS_SALE_CREATED, { receiptNo: 7, totalKobo: 150000 })).toBe('Sale #7 · \u20a61500.00');
    expect(shape(ACTIONS.INVENTORY_ADJUSTED, { medicationId: 4915, delta: 4, reasonCode: 'COUNT_CORRECTION' }))
      .toBe('Stock adjusted · +4 × med 4915 · COUNT_CORRECTION');
  });

  it('reads well with no details (old rows) and recovers the medication from the entity', () => {
    expect(shape(ACTIONS.POS_SALE_CREATED, null)).toBe('Sale recorded');
    expect(shape(ACTIONS.INVENTORY_ARCHIVED, null, { entityType: 'MedicationAvailability', entityId: '4915' }))
      .toBe('Medication archived · med 4915');
    for (const a of [ACTIONS.INVENTORY_RECEIVED, ACTIONS.INVENTORY_ADJUSTED, ACTIONS.INVENTORY_PRICE_CHANGED, ACTIONS.POS_SALE_VOIDED]) {
      expect(shape(a, null)).not.toContain('—');
    }
  });
});
