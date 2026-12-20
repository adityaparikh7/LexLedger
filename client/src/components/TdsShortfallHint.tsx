import { formatINR } from '../format';

/**
 * Shown under a payment row when less than the invoice is covered. Offers to record the difference as TDS
 * withheld; by default it stays due, so a part-payment is never turned into "paid" by accident.
 */
export default function TdsShortfallHint({ amount, onApply }: { amount: number; onApply: () => void }) {
  return (
    <div className="payment-hint">
      <span>{formatINR(amount)} still due.</span>
      <button type="button" className="btn btn-link" onClick={onApply}>Record it as TDS withheld</button>
    </div>
  );
}
