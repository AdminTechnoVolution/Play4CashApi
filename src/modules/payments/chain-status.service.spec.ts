import axios from 'axios';
import { Types } from 'mongoose';
import { ChainStatusService } from './chain-status.service';

jest.mock('axios');
const post = axios.post as jest.Mock;

const HASH = '0x' + 'ab'.repeat(32);
const ADDRESS = '0x7067B1Fc6A5af4A6E6D9138D93c520909781F8d3';
const USDT = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topicFor = (address: string) => '0x' + address.toLowerCase().replace(/^0x/, '').padStart(64, '0');

function service(order: any) {
  const db: any = { collection: () => ({ findOne: jest.fn(async (q: any) => (q.userId === order.userId ? order : null)) }) };
  return new ChainStatusService(db, { get: () => undefined } as any);
}
function node(replies: { tx?: any; receipt?: any; head?: string; finalized?: any; block?: any }) {
  post.mockImplementation(async (_url: string, body: any[]) => ({
    data: body.map(call => ({ jsonrpc: '2.0', id: call.id, result:
      call.method === 'eth_getTransactionByHash' ? replies.tx
        : call.method === 'eth_getTransactionReceipt' ? replies.receipt
          : call.method === 'eth_blockNumber' ? replies.head
            : call.params[0] === 'finalized' ? replies.finalized : replies.block })),
  }));
}
const receipt = (status: string, to: string, amount: bigint) => ({ blockNumber: '0x64', status,
  logs: [{ address: USDT, topics: [TRANSFER, topicFor('0x1'), topicFor(to)], data: '0x' + amount.toString(16) }] });

describe('ChainStatusService', () => {
  const userId = 'user-1';
  const order = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', network: 'POLYGON', address: ADDRESS, txHash: HASH };
  beforeEach(() => post.mockReset());

  it('reports confirming with confirmations and the USDT received at the withdrawal address', async () => {
    node({ tx: { hash: HASH }, receipt: receipt('0x1', ADDRESS, 10_500000n), head: '0x6d', finalized: { number: '0x60' }, block: { timestamp: '0x5f5e100' } });
    await expect(service(order).withdrawalStatus(userId, String(order._id))).resolves.toMatchObject({
      state: 'confirming', blockNumber: 100, confirmations: 10, received: '10.500000', timestamp: new Date(100000000 * 1000).toISOString() });
  });
  it('reports finalized once the block is behind the finalized checkpoint', async () => {
    node({ tx: { hash: HASH }, receipt: receipt('0x1', ADDRESS, 1n), head: '0x70', finalized: { number: '0x65' }, block: {} });
    await expect(service(order).withdrawalStatus(userId, String(order._id))).resolves.toMatchObject({ state: 'finalized', received: '0.000001' });
  });
  it('flags a mined transaction that did not pay the withdrawal address', async () => {
    node({ tx: { hash: HASH }, receipt: receipt('0x1', '0x0000000000000000000000000000000000000001', 5n), head: '0x70', finalized: { number: '0x65' }, block: {} });
    await expect(service(order).withdrawalStatus(userId, String(order._id))).resolves.toMatchObject({ state: 'mismatch' });
  });
  it('reports failed, pending and not found transactions', async () => {
    node({ tx: { hash: HASH }, receipt: receipt('0x0', ADDRESS, 5n), head: '0x70', finalized: null, block: {} });
    await expect(service(order).withdrawalStatus(userId, String(order._id))).resolves.toMatchObject({ state: 'failed' });
    node({ tx: { hash: HASH }, receipt: null, head: '0x70' });
    await expect(service({ ...order, _id: new Types.ObjectId() }).withdrawalStatus(userId, String(new Types.ObjectId()))).resolves.toMatchObject({ state: 'pending' });
    node({ tx: null, receipt: null, head: '0x70' });
    await expect(service({ ...order, _id: new Types.ObjectId() }).withdrawalStatus(userId, String(new Types.ObjectId()))).resolves.toMatchObject({ state: 'not_found' });
  });
  it('does not query the chain before the payout has a hash, nor for another user', async () => {
    await expect(service({ ...order, txHash: undefined }).withdrawalStatus(userId, String(order._id))).resolves.toMatchObject({ state: 'not_sent' });
    await expect(service(order).withdrawalStatus('someone-else', String(order._id))).rejects.toThrow('PAYMENT_NOT_FOUND');
    expect(post).not.toHaveBeenCalled();
  });
  it('answers unavailable instead of failing when the node is down', async () => {
    post.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service(order).withdrawalStatus(userId, String(order._id))).resolves.toMatchObject({ state: 'unavailable', txHash: HASH });
  });
});
