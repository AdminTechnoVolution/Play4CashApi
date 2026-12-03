/** On-chain transaction hash helpers for withdrawals. Display/audit only: never used for ledger decisions. */

const EVM_TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** The on-chain hash from a NOWPayments payout entry, or null when absent or not a well-formed EVM tx hash. */
export function extractTxHash(payout: any): string | null {
  for (const value of [payout?.hash, payout?.tx_hash, payout?.txid]) {
    if (typeof value === 'string' && EVM_TX_HASH.test(value.trim())) return value.trim();
  }
  return null;
}

