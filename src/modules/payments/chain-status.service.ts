import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import axios from 'axios';
import Decimal from 'decimal.js';

/**
 * Live on-chain status of a withdrawal, read straight from a Polygon node so players can follow delivery inside the
 * app. Display-only: nothing here ever changes an order or the ledger.
 */
export type ChainState = 'not_sent' | 'not_found' | 'pending' | 'confirming' | 'finalized' | 'failed' | 'mismatch' | 'unavailable';
export interface ChainStatus {
  state: ChainState;
  txHash?: string;
  blockNumber?: number;
  confirmations?: number;
  timestamp?: string;
  /** USDT actually transferred to the withdrawal address in this transaction. */
  received?: string;
  checkedAt: string;
}

/** USDT (PoS) on Polygon — the token NOWPayments pays out as `usdtmatic`. */
const USDT_POLYGON = '0xc2132d05d31c914a87c6611c10748aeb04b58e8f';
const USDT_DECIMALS = 6;
/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const DEFAULT_RPC = 'https://polygon-bor-rpc.publicnode.com';
/** Used only if the node does not support the `finalized` block tag. */
const FALLBACK_FINALITY_CONFIRMATIONS = 128;
const CACHE_MS = 8000;
const FINAL_CACHE_MS = 10 * 60000;

@Injectable()
export class ChainStatusService {
  private readonly logger = new Logger(ChainStatusService.name);
  private readonly cache = new Map<string, { at: number; value: ChainStatus }>();
  constructor(@InjectConnection() private readonly db: Connection, private readonly config: ConfigService) {}

  async withdrawalStatus(userId: string, orderId: string): Promise<ChainStatus> {
    const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(orderId), userId, kind: 'withdrawal' });
    if (!order) throw new NotFoundException('PAYMENT_NOT_FOUND');
    if (!order.txHash || String(order.network).toUpperCase() !== 'POLYGON') return { state: 'not_sent', checkedAt: new Date().toISOString() };
    const key = `${order._id}:${order.txHash}`;
    const hit = this.cache.get(key);
    const ttl = hit && ['finalized', 'failed', 'mismatch'].includes(hit.value.state) ? FINAL_CACHE_MS : CACHE_MS;
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    let value: ChainStatus;
    try { value = await this.read(String(order.txHash), String(order.address)); }
    catch (error) {
      this.logger.warn(`event=chain_status_unavailable id=${order._id} ${(error as Error).message}`);
      return hit?.value ?? { state: 'unavailable', txHash: order.txHash, checkedAt: new Date().toISOString() };
    }
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  private async rpc(calls: Array<[string, unknown[]]>): Promise<any[]> {
    const url = this.config.get<string>('POLYGON_RPC_URL') || DEFAULT_RPC;
    const { data } = await axios.post(url, calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params })),
      { timeout: 8000, headers: { 'content-type': 'application/json' } });
    if (!Array.isArray(data)) throw new Error('RPC_BAD_RESPONSE');
    return calls.map((_, id) => {
      const reply = data.find((r: any) => r?.id === id);
      if (!reply) throw new Error('RPC_MISSING_REPLY');
      return reply.error ? { __error: reply.error } : reply.result;
    });
  }

  private async read(txHash: string, address: string): Promise<ChainStatus> {
    const checkedAt = new Date().toISOString();
    const [tx, receipt, head, finalized] = await this.rpc([
      ['eth_getTransactionByHash', [txHash]], ['eth_getTransactionReceipt', [txHash]],
      ['eth_blockNumber', []], ['eth_getBlockByNumber', ['finalized', false]],
    ]);
    const failed = [tx, receipt, head].find(r => r?.__error);
    if (failed) throw new Error(`RPC_ERROR ${JSON.stringify(failed.__error).slice(0, 200)}`);
    if (!tx) return { state: 'not_found', txHash, checkedAt };
    if (!receipt || !receipt.blockNumber) return { state: 'pending', txHash, checkedAt };
    const blockNumber = parseInt(receipt.blockNumber, 16);
    const headNumber = parseInt(head, 16);
    const confirmations = Math.max(0, headNumber - blockNumber + 1);
    const [block] = await this.rpc([['eth_getBlockByNumber', [receipt.blockNumber, false]]]);
    const timestamp = block && !block.__error && block.timestamp ? new Date(parseInt(block.timestamp, 16) * 1000).toISOString() : undefined;
    const base = { txHash, blockNumber, confirmations, timestamp, checkedAt };
    if (receipt.status !== '0x1') return { state: 'failed', ...base };
    const to = address.toLowerCase().replace(/^0x/, '');
    const raw = (receipt.logs ?? [])
      .filter((log: any) => String(log.address).toLowerCase() === USDT_POLYGON && log.topics?.[0] === TRANSFER_TOPIC
        && String(log.topics?.[2] ?? '').toLowerCase().endsWith(to))
      .reduce((sum: bigint, log: any) => sum + BigInt(log.data), 0n);
    if (raw === 0n) return { state: 'mismatch', ...base };
    const received = new Decimal(raw.toString()).div(10 ** USDT_DECIMALS).toFixed(USDT_DECIMALS);
    const finalizedNumber = finalized && !finalized.__error && finalized.number ? parseInt(finalized.number, 16) : null;
    const isFinal = finalizedNumber !== null ? blockNumber <= finalizedNumber : confirmations >= FALLBACK_FINALITY_CONFIRMATIONS;
    return { state: isFinal ? 'finalized' : 'confirming', ...base, received };
  }
}
