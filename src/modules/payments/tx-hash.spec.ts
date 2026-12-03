import { extractTxHash } from './tx-hash';

const HASH = '0x' + 'ab12'.repeat(16);

describe('withdrawal tx hash', () => {
  it('reads the hash from any known provider field', () => {
    expect(extractTxHash({ hash: HASH })).toBe(HASH);
    expect(extractTxHash({ tx_hash: ` ${HASH} ` })).toBe(HASH);
    expect(extractTxHash({ txid: HASH })).toBe(HASH);
  });
  it('ignores missing or malformed hashes', () => {
    expect(extractTxHash({})).toBeNull();
    expect(extractTxHash(null)).toBeNull();
    expect(extractTxHash({ hash: '' })).toBeNull();
    expect(extractTxHash({ hash: '0x123' })).toBeNull();
    expect(extractTxHash({ hash: 'javascript:alert(1)' })).toBeNull();
  });
});
