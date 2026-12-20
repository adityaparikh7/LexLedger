/** A payment row as typed into the form: both amounts are still the raw input strings. */
export interface PaymentRowAmounts {
  amount_received: string;
  tds_amount: string;
}

const num = (value: string) => parseFloat(value) || 0;

/** Round to paise so sums of decimal inputs don't leave float noise such as 9999.999999999998. */
const toPaise = (n: number) => Math.round(n * 100) / 100;

/**
 * The amount a user could record as TDS withheld on payment row `index`: whatever of the invoice total
 * is not covered by the other rows and by this row's amount received. Returns 0 when there is nothing to
 * suggest (no amount typed yet, TDS already entered, or the invoice is fully covered).
 *
 * This is only ever offered, never filled in on its own: a payment smaller than the balance is as likely
 * to be a part-payment with the rest still due as it is to be a payment net of TDS.
 */
export function suggestedTds(total: number, rows: PaymentRowAmounts[], index: number): number {
  const row = rows[index];
  if (!row || num(row.amount_received) <= 0 || num(row.tds_amount) > 0) return 0;
  const others = rows.reduce((sum, r, i) => (i === index ? sum : sum + num(r.amount_received) + num(r.tds_amount)), 0);
  const shortfall = toPaise(total - others - num(row.amount_received));
  return shortfall > 0.01 ? shortfall : 0;
}
